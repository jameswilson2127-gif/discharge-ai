// extract — reads photos of progress sheets / investigations / treatment charts
// with Gemini and returns structured, reviewable data. Nothing is stored:
// photos live only in this request's memory, and only token counts/cost are logged.
// Deploy: supabase functions deploy extract --no-verify-jwt

const env = (k: string, d = "") => Deno.env.get(k) ?? d;

const CORS = {
  "Access-Control-Allow-Origin": env("ALLOWED_ORIGIN", "*"),
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

// Countries where the service is not offered yet (strict health-data laws: US, UK, EU/EEA,
// Switzerland, Canada, Australia). The country comes from Cloudflare's IP lookup.
const BLOCKED = new Set(("US PR GU VI AS MP UM GB GG JE IM AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE " +
  "IS LI NO CH CA AU GF GP MQ RE YT MF").split(" "));
const ipCountry = (req: Request) => (req.headers.get("cf-ipcountry") ?? "").toUpperCase();
const regionBlocked = (req: Request) => BLOCKED.has(ipCountry(req));
const REGION_MSG = "Discharge AI is not available in your country yet. Coming soon.";
// Where the doctor works: the country the app sends (detected from their connection), else the
// server's own IP lookup, else India. Shapes the AI's wording, units and which ID numbers to hide.
const SOUTH_ASIA = new Set(["IN", "NP", "BD", "LK", "PK", "BT", "MV"]);
function placeOf(req: Request, body: any) {
  const pick = (c: string) => (/^[A-Z]{2}$/.test(c) && !BLOCKED.has(c) ? c : "");
  const code = pick(String(body?.country ?? "").toUpperCase()) || pick(ipCountry(req)) || "IN";
  let name = code;
  try { name = new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code; } catch { /* keep code */ }
  return { code, name, southAsia: SOUTH_ASIA.has(code) };
}

const MAX_IMAGES = 30;
const LONG_FILE = 15; // 15+ pages are always read as Detailed
const MAX_IMAGE_B64 = 3_000_000; // ~2.2 MB per image after client compression
const MAX_TOTAL_B64 = 19_000_000; // long files are sent smaller by the app
const OK_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const LABELS: Record<string, string> = {
  progress: "Progress sheet / clinical notes",
  investigation: "Investigation report",
  treatment: "Treatment / medication chart",
  admission: "Admission notes / case sheet",
  other: "Other document",
};

// ---------- Supabase helpers (plain fetch, no SDK) ----------
function serviceHeaders() {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const h: Record<string, string> = { apikey: key, "content-type": "application/json" };
  if (key.startsWith("eyJ")) h.Authorization = `Bearer ${key}`;
  return h;
}

async function getUser(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: env("SUPABASE_ANON_KEY") },
  });
  if (!r.ok) return null;
  const u = await r.json();
  return u?.id ? u : null;
}

/** Pro right now (paid or the January offer): same rule as use_quota and isPro() in app.js. */
async function userIsPro(id: string): Promise<boolean> {
  try {
    const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/profiles?id=eq.${id}&select=pro_until`, { headers: serviceHeaders() });
    const u = r.ok ? (await r.json())?.[0] : null;
    return !!(u?.pro_until && Date.parse(u.pro_until) > Date.now());
  } catch { return false; }
}

async function rpc(name: string, args: unknown) {
  const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/rpc/${name}`, {
    method: "POST", headers: serviceHeaders(), body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`rpc ${name} failed: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

// ---------- Usage & cost logging (token counts only, never patient data) ----------
const DEFAULT_PRICES: Record<string, [number, number]> = { // USD per 1M tokens [input, output]
  "gemini-2.5-flash": [0.30, 2.50],
  "gemini-2.5-flash-lite": [0.10, 0.40],
  "gemini-3.1-flash-lite": [0.25, 1.50],
  "gemini-3.8-flash": [0.75, 3.75], // intro rate; Google doubles it from 1 Jan 2027 (set PRICES_JSON then)
  "gemini-flash-lite-latest": [0.25, 1.50], // approx. (Flash-Lite family); set PRICES_JSON for exact
};
function priceFor(model: string): [number, number] {
  try {
    const custom = JSON.parse(env("PRICES_JSON", "{}"));
    if (Array.isArray(custom[model])) return [Number(custom[model][0]), Number(custom[model][1])];
  } catch { /* ignore bad JSON */ }
  return DEFAULT_PRICES[model] ?? DEFAULT_PRICES["gemini-2.5-flash"];
}
export function costOf(usage: any, model: string) {
  const input_tokens = Number(usage?.promptTokenCount ?? 0);
  const output_tokens = Number(usage?.candidatesTokenCount ?? 0) + Number(usage?.thoughtsTokenCount ?? 0);
  const [pin, pout] = priceFor(model);
  const thinking_tokens = Number(usage?.thoughtsTokenCount ?? 0); // already included in output_tokens
  return { input_tokens, output_tokens, thinking_tokens, cost_usd: +((input_tokens * pin + output_tokens * pout) / 1e6).toFixed(6) };
}
async function logUsage(row: Record<string, unknown>) {
  const post = (r: Record<string, unknown>) => fetch(`${env("SUPABASE_URL")}/rest/v1/usage_events`, {
    method: "POST", headers: { ...serviceHeaders(), Prefer: "return=minimal" }, body: JSON.stringify(r),
  });
  try {
    const r = await post(row);
    // If a newer column isn't in the database yet (SQL file not run), still log the basics.
    if (r.status === 400) {
      const { thinking_tokens, length, case_id, photos, photo_sig, charged, ...basic } = row;
      await post(basic);
    }
  } catch (e) { console.error("logUsage", e); }
}

// ---------- Gemini ----------
// Parse without ever putting AI text into an error message (V8's JSON errors quote the input,
// which could carry patient details into logs).
function safeParse(text: string) {
  try { return JSON.parse(text); } catch { throw new Error("AI returned malformed JSON"); }
}

// Defence in depth: strip identifier-like numbers even if they slip past the photo mask / prompt.
const ID_PATTERNS: [RegExp, string][] = [
  [/\b\d{2}-\d{4}-\d{4}-\d{4}\b/g, "[ID removed]"],                 // ABHA number
  [/\b\d{4}[ -]\d{4}[ -]\d{4}\b/g, "[ID removed]"],                  // Aadhaar (spaced)
  [/(?:\+91[ -]?|\b0)?\b[6-9]\d{4}[ -]?\d{5}\b/g, "[phone removed]"],  // Indian mobile
  [/\b784[- ]?\d{4}[- ]?\d{7}[- ]?\d\b/g, "[ID removed]"],             // Emirates ID
  [/\b\d{9}[VvXx]\b/g, "[ID removed]"],                                   // Sri Lanka NIC (old)
  [/\+\d{1,3}[ -]?\(?\d{1,4}\)?(?:[ -]?\d{2,4}){2,4}\b/g, "[phone removed]"], // any number with +country code
  [/\b0[5-9]\d{1,2}[ -]\d{3}[ -]?\d{3,4}\b/g, "[phone removed]"],                // spaced local mobiles (Gulf 05x, Africa 07x/08x/09x)
  [/\b\d{10,}\b/g, "[number removed]"],                                // any long ID-like run
  [/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email removed]"],
];
export function scrub(v: unknown): unknown {
  if (typeof v === "string") return ID_PATTERNS.reduce((s, [re, r]) => s.replace(re, r), v);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
}

// Server-side check that the user has accepted the current Terms of Use.
async function termsAccepted(uid: string) {
  const need = Number(env("TERMS_VERSION", "1"));
  const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/profiles?id=eq.${uid}&select=terms_version`, { headers: serviceHeaders() });
  if (!r.ok) return false;
  const rows = await r.json();
  return Number(rows?.[0]?.terms_version ?? 0) >= need;
}

// Gemini 3.x models take a thinking *level*; older models take a token budget.
function thinkingCfg(model: string, budget: number, level: string) {
  return /^gemini-3/.test(model) ? (level ? { thinkingLevel: level } : undefined) : { thinkingBudget: budget };
}

async function callGemini(opts: {
  system: string; parts: unknown[]; schema: unknown; maxTokens: number; thinkingBudget: number; thinkingLevel: string;
}) {
  let model = env("GEMINI_VISION_MODEL", env("GEMINI_MODEL", "gemini-3.1-flash-lite"));
  // If a model rejects the requested thinking setting (e.g. "minimal"), retry once with "low".
  let level = opts.thinkingLevel;
  const makeBody = () => JSON.stringify({
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [{ role: "user", parts: opts.parts }],
    generationConfig: {
      ...(/^gemini-3/.test(model) ? {} : { temperature: 0.1 }), // Gemini 3: keep default temperature (low values can loop)
      responseMimeType: "application/json",
      responseSchema: opts.schema,
      maxOutputTokens: opts.maxTokens,
      thinkingConfig: thinkingCfg(model, opts.thinkingBudget, level),
    },
  });
  // Gemini 3.1 Flash-Lite only. When it is busy (429/503): retry it twice (a backup model can be
  // set with the GEMINI_FALLBACK_MODEL secret; none by default). The app then retries by itself.
  const models = [model, env("GEMINI_FALLBACK_MODEL", "")].filter((m, i, a) => m && a.indexOf(m) === i);
  let last = "";
  for (const m of models) {
    model = m; level = opts.thinkingLevel;
    let body = makeBody();
    let busyTries = 0;
    let busy = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env("GEMINI_API_KEY") }, body },
      );
      if (r.ok) {
        const data = await r.json();
        const cand = data?.candidates?.[0];
        const text = (cand?.content?.parts ?? [])
          .filter((p: { text?: string; thought?: boolean }) => p.text && !p.thought)
          .map((p: { text: string }) => p.text).join("");
        const finish = cand?.finishReason ?? "no candidate";
        const outTok = data?.usageMetadata?.candidatesTokenCount ?? "?";
        const thinkTok = data?.usageMetadata?.thoughtsTokenCount ?? 0;
        if (!text) {
          last = `Empty AI response (${finish})`;
        } else {
          try {
            return { data: JSON.parse(text), usage: data.usageMetadata ?? null, model };
          } catch {
            // Never log the text itself (it may contain patient details) — only why it failed.
            last = `AI returned malformed JSON (finish: ${finish}, output ${outTok} tok, thinking ${thinkTok} tok, model ${model})`;
          }
        }
        if (attempt === 0) continue; // one retry for truncated / looping output
        throw Object.assign(new Error(last), { model, usage: data.usageMetadata });
      }
      last = `${r.status} ${await r.text()}`;
      if (r.status === 400 && /thinking/i.test(last) && level !== "low") { level = "low"; body = makeBody(); attempt--; continue; }
      if (r.status === 429 || r.status >= 500) {
        busy = true;
        if (++busyTries <= 2) { await new Promise((s) => setTimeout(s, 1500 * busyTries)); attempt--; continue; }
      }
      break; // other errors: don't retry
    }
    if (!busy) break; // only switch models when Google says the model is busy
  }
  throw Object.assign(new Error(last.startsWith("AI returned") || last.startsWith("Empty") ? last : `Gemini error: ${last.slice(0, 200)}`), { model });
}

// ---------- Prompt + schema ----------
// Appended to SYSTEM according to the summary length the doctor chose.
const DETAIL_RULES: Record<string, string> = {
  concise: `\n\nDETAIL LEVEL: CONCISE. case_story: about 150–300 words. Daily progress: 2–3 sentences per day, focused on what changed (new symptoms, abnormal vitals, results, treatment started/stopped/changed, procedures, consults, complications). Keep every number you mention. Specialised results: the key finding and main values only. All other fields as usual — never drop a drug change, a held drug, an allergy, a complication or a discharge drug.`,
  standard: `\n\nDETAIL LEVEL: STANDARD. case_story: about 250–500 words. Daily progress: 3–5 sentences per day covering status, key vitals, results, treatment changes, procedures, consults and plan. Specialised results: main findings with their values. Never drop a drug change, a held drug, an allergy, a complication or a discharge drug.`,
  detailed: `\n\nDETAIL LEVEL: DETAILED. case_story: as long as needed to hold every fact (often 400–900 words; 800–1500 words for long files of 15+ pages). Daily progress: one row for EVERY dated note, 3–8 sentences each, transcribing everything written with every number; never merge or skip days in a long file. Specialised results in full (every marker, every value).`,
};

const SYSTEM = `You are a meticulous medical records transcriber in an Indian government teaching hospital (any department, medical or surgical: General Medicine, Oncology, Nephrology, Cardiology, Pulmonary Medicine, Neurology, Gastroenterology, General Surgery, Orthopaedics, Obstetrics and Gynaecology, Urology, Neurosurgery, ENT, Ophthalmology, Surgical Oncology, CTVS and others).
You receive photos of a single in-patient's case file: handwritten progress notes, printed or handwritten investigation reports, treatment/medication charts, and in surgical and obstetric cases operation notes, anaesthesia records, labour/partograph notes, drain charts and histopathology reports.
Your job is ONLY to transcribe and organise what is written. You are not diagnosing or advising.
Read EVERY photo completely, including margins, boxed text, arrows and side columns. Photos may be rotated; read them in any orientation. A single note often mixes history, old reports, examination and plan on one page.

HOW INDIAN WARD NOTES ARE WRITTEN (read them this way)
- Vitals jotted in the left margin under a date/time (e.g. "20/11/26 06:10 PM  BP-130/100 PR-88 SpO2-97%") are the vitals at that time. The first dated note with vitals = admission vitals.
- "c/o" complaints of; "k/c/o" known case of; "h/o" history of; "s/p" or "S/P" status post; "O/E" on examination; "P/A" per abdomen; "B/L AE ⊕ NBVS" bilateral air entry equal, normal vesicular breath sounds; "S1S2 ⊕ M0" S1 S2 heard, no murmur; "Imp"/"Impression" working diagnosis; "Adv" advice/orders; "Rx" treatment.
- "W/H" or "w/h" = WITHHELD (drug stopped); "c/w" = CONTINUE WITH; "STAT" once now; "SOS" as needed; "I/O charting" intake-output charting; "Inv N/A" investigations not available; "sent inv" tests sent.
- "No X" / "No h/o X" / "N/H/O" = negative history (the patient did NOT have X). Never record a negated item as something that happened.
- "↓" or "→" between lines means "then / followed by / led to": keep the sequence.
- "?X" means suspected X — keep the "?" meaning as "suspected".
- Crossed-out text is a correction: ignore it, unless the same content appears un-crossed elsewhere.
- Lab shorthand: "CBC 10.8/6.78/174K" = Hb/TLC/platelets; "RFT 11/0.55" = urea/creatinine; "LFT 0.46/0.20 24/15/105 7.1/4.51/2.6" = T.bil/D.bil, SGOT/SGPT/ALP, total protein/albumin/globulin; "SE" serum electrolytes. Split these into separate investigation rows with the right test names.

DATES OF EVENTS vs DATE OF THE NOTE
- The date written at the top of a note is when the note was written. The history recorded inside it can be months or years older (e.g. a note dated 26/10/2026 may recount "Oct 2024 → swelling of face"). Give every event the date written next to IT; never stamp old history with the note's date.
- Flow-chart histories (arrows, boxes, braces, timelines drawn across the page) are read in the order of the arrows, start to end.
- PAGE ORDER IS NOT TIME ORDER: photos may be out of order (a report photographed before the note that ordered it, a later day's sheet on top). Always place events by the dates and times written on them, never by which photo they appear on. When a date or note gives a time ("02:00 AM", "8 pm", "2230 hrs"), keep the time with the date in the "date" field (e.g. "12/11/2026 02:00 AM") so events on the same day can be ordered.

STRICT RULES
0. "case_story" FIRST: before filling other fields, write case_story — a faithful, complete transcription in prose of the whole case IN DATE AND TIME ORDER (by the dates and times written, not the order of the photos; on the same day, follow the written times, and a test or treatment ordered because of an event comes after that event): the original illness and every past treatment line (regimen names, number of cycles with dates, surgeries with dates, radiotherapy), every relapse/progression and its investigations (PET-CT, biopsy, marrow, with findings and values), complications and how they were treated, and then this admission day by day (complaints, vitals, results, every drug with dose/route/frequency/duration, procedures, operations with their findings, post-operative days, consults), ending with the discharge orders. Use only what is written; keep every date, number, dose and drug name exactly; keep route/form exactly (eye drops/eye ointment are NOT oral drugs). Keep specialty details exactly as written: chemotherapy regimen with cycle/day number, height, weight, BSA and each drug dose (mg and mg/m²); dialysis sessions, access and UF; NIV/ventilator settings and every ABG; GCS, power grading, NIHSS/mRS; CAG/PCI findings with stent sizes and LVEF; endoscopy findings with EVL bands; paracentesis volumes. Mark unclear readings with [?]. Length per DETAIL LEVEL, but never omit a dated event, a drug or a result.
1. Never invent, infer or "correct" values. If something is not written, leave the field empty.
2. If a word, number, drug name or dose is hard to read, write your best reading followed by " [?]" AND add an entry to "unclear_items". Doses, drug names, dates and lab values matter most.
3. Keep standard medical abbreviations as written (TDS, BD, OD, HS, SOS, STAT, IV, IM, PO, Inj, Tab, Neb, s/p, k/c/o, etc.). Local brand names are fine (e.g. Levera, Pantop, Emset, Duolin, Budecort).
4. Dates as DD/MM/YYYY when the year is known, otherwise as written.
5. PRIVACY: Do NOT transcribe any identifier anywhere: the patient's name, relatives'/attendants' names, address, phone number, e-mail, UHID, IPD/CR/MRD/file/registration number, bed or ward number, Aadhaar, ABHA, PM-JAY/insurance ID, national ID card number (e.g. Emirates ID, Iqama/residence permit, CNIC, NIC, NIN), passport number, or photographs of faces. Ignore them even if clearly visible. Age and sex are allowed. Refer to the person only as "the patient".
6. Medications: one row per distinct drug order, including additives (e.g. "KCl 10 mEq/L in RL"). If a dose was changed, make a separate row for each regimen with dates in "dates". Put the dosage form in "form" (INJ, TAB, CAP, SYP, NEB, INH, IVF, OINT, DROPS, SACHET, other). "on_discharge" is true if the drug appears in a discharge/advice list, OR in the "Adv"/"Ad"/"c/w" orders of the LAST dated note(s) of a patient who is improving, sent home or reviewed in OPD, OR it is a course prescribed for a fixed duration ("x 5 days", "for 2 days", "SOS") that continues after discharge, OR it is an eye/ear drop or local treatment advised by a specialist to continue; false for drugs that were withheld or stopped, for chemotherapy given in hospital, and for one-time (STAT) doses. When a drug is crossed out and rewritten (e.g. "150" crossed, "160" written), use the un-crossed value.
7. Investigations: one row per numeric test result with its date and unit if written; add the conventional unit only when the test has one standard unit (Hb g/dL; urea, creatinine, bilirubin mg/dL; Na, K, Cl mmol/L; SGOT, SGPT, ALP U/L; total protein, albumin, globulin g/dL; ESR mm/hr; TLC and platelets ×10³/µL when written with "K"). Specialised or descriptive results — bone marrow, flow cytometry (list EVERY marker and whether positive/negative), serum free light chains with ratio, SPEP/immunofixation, MRD, PET-CT, CT/MRI/USG, biopsy, cultures, echo — go in "imaging_and_other_tests" with their own dates and the full finding. Include reports from BEFORE this admission (outside/referral/previous reports, old discharge cards) with their own report dates — never re-date them to the admission. Put abnormal flag "H" or "L" only if printed or obvious from the printed reference range; otherwise "".
8. Daily progress: one row per dated note (if a day has several notes, e.g. morning/evening/night, keep them in that day's row in time order). Transcribe faithfully and in DETAIL, keeping every number. Cover whatever is written of: complaints/symptoms; vitals (BP, PR, RR, SpO2 with O2 support, temperature, GCS, RBS); intake/output and urine output; examination findings by system; investigations reported or reviewed that day with values; treatment changes (drugs started, stopped or dose changed, by name; fluids, oxygen, transfusions); procedures; specialist opinions and their advice; the plan. Length per day: see DETAIL LEVEL at the end. Do not shorten to a vague summary such as "patient stable".
9. Events: significant events (procedures, dialysis, intubation, transfusion, arrest/CPR, specialist consults, complications) with date and time if written.
10. Past history: fill "past_events" with every earlier illness, diagnosis, hospitalisation, procedure and long-term treatment, keeping when it happened as written. Durations such as "k/c/o T2DM x 8 yrs" go here too ("8 years back"). Convert relative times only if the note gives the reference date.
11. Discharge plan: drugs withheld/on hold → "held_drugs"; tests sent or planned whose results are awaited → "pending_investigations"; follow-up instructions (OPD, unit, timing) → "follow_up_plan".
12a. Allergies: copy every documented drug allergy and every written instruction to avoid a drug or drug class ("Avoid NSAIDs", "Allergic to sulfa") into "allergies". "NKDA"/"no known drug allergy" → leave empty.
12. "department": the treating department written or printed on the patient's own sheets, OPD card or resident's stamp (e.g. "Medical Oncology and Hematology"), not the department printed on a borrowed blank form (e.g. a "Department of Nephrology" investigation sheet used by another unit).
13. Dates matter: copy every date (and time, when written) on notes, reports and charts so events can be placed in order.
14. If a photo is unreadable or irrelevant, mention it in "unclear_items".
15. Operations and deliveries: one "operations" row per operation, delivery or bedside procedure in THIS admission (including LSCS, normal delivery, debridement, ICD insertion, catheterisation under anaesthesia), with its date, the operation name with side, the anaesthesia (general / spinal / regional / local / peribulbar), and in "details" everything the operation or delivery note says: indication, position and incision or approach, intra-operative findings, what was done, implants with type and size, mesh, stents, grafts, drains with site, specimen sent for histopathology, blood loss, transfusion, intra-operative events, where the patient was shifted, and for deliveries the time of birth, baby's sex, birth weight, APGAR scores, liquor, placenta, episiotomy or tear. Operations from earlier admissions go in "past_events". Post-operative days ("POD 2") are progress notes: keep the POD with the date. Drain output and removal, catheter or stent removal, suture or staple removal and wound status go in daily_progress on their day. Histopathology reports go in "imaging_and_other_tests" with test "Histopathology" and the full report.`;

const S = { type: "STRING" };
const SCHEMA = {
  type: "OBJECT",
  properties: {
    case_story: { type: "STRING", description: "Complete chronological transcription of the whole case in prose — see rule 0. Write this first." },
    age: S, sex: { type: "STRING", description: "Male, Female or empty" },
    admission_date: S, discharge_date: S, department: S,
    known_case_of: { type: "ARRAY", items: S, description: "Pre-existing comorbidities / habits (e.g. T2DM, HTN, alcohol use, smoker)" },
    chief_complaints: { type: "ARRAY", items: S, description: "Each with duration, e.g. 'Fever x 4 days'" },
    history_of_present_illness: { type: "STRING", description: "Detailed, in time order, with durations and sequence of symptoms exactly as written" },
    relevant_negative_history: S,
    past_history_and_medications: S,
    past_events: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { when: S, detail: S }, required: ["detail"] },
      description: "Past illnesses, earlier diagnoses, previous hospitalisations, surgeries/procedures and long-term treatment, each with when it happened as written (date, month/year, year, or 'x years back')",
    },
    admission_examination: {
      type: "OBJECT",
      properties: {
        general_condition_sensorium: S,
        bp: S, pulse: S, rr: S, temperature: S, spo2: S, gcs: S,
        general_examination: S, cvs: S, rs: S, abdomen: S, cns: S,
      },
    },
    diagnoses: { type: "ARRAY", items: S, description: "Working/final diagnoses exactly as written by doctors, most important first" },
    investigations: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { date: S, test: S, value: S, unit: S, flag: S },
        required: ["test", "value"],
      },
    },
    imaging_and_other_tests: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { date: S, test: S, finding: S }, required: ["test", "finding"] },
      description: "USG, CT, MRI, X-ray, ECG, Echo, cultures, serology, CSF, etc.",
    },
    events: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { date: S, description: S }, required: ["description"] },
    },
    operations: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { date: S, procedure: S, anaesthesia: S, details: S }, required: ["procedure"] },
      description: "Operations, deliveries and procedures in this admission — see rule 15",
    },
    daily_progress: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { date: S, note: S }, required: ["note"] },
    },
    medications: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          form: S, drug: S, dose: S, route: S, frequency: S, dates: S,
          on_discharge: { type: "BOOLEAN" },
        },
        required: ["drug"],
      },
    },
    allergies: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { drug: S, reaction: S }, required: ["drug"] },
      description: "Documented drug allergies AND documented 'avoid X' instructions (drug or class), with the reaction/reason if written",
    },
    held_drugs: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { drug: S, reason: S }, required: ["drug"] },
      description: "Drugs withheld / kept on hold, with the reason if written",
    },
    pending_investigations: { type: "ARRAY", items: S, description: "Tests sent or planned whose results are awaited" },
    follow_up_plan: S,
    condition_at_last_note: {
      type: "OBJECT",
      properties: { status: S, bp: S, pulse: S, rr: S, spo2: S, other: S },
    },
    unclear_items: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { where: S, reading: S, reason: S }, required: ["where", "reason"] },
    },
  },
  required: ["case_story", "diagnoses", "medications", "investigations", "daily_progress", "unclear_items"],
};

// ---------- Merging the two halves of a long file ----------
function sumUsage(us: any[]) {
  const out: Record<string, number> = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 };
  for (const u of us) for (const k of Object.keys(out)) out[k] += Number(u?.[k] ?? 0);
  return out;
}
const blank = (v: unknown) => v == null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length);
const normDate = (d: unknown) => String(d ?? "").replace(/\s+/g, "").toLowerCase();
export function mergeReads(parts: any[]) {
  const [a, ...rest] = parts.map((p) => (p && typeof p === "object" ? p : {}));
  const out: any = { ...a };
  for (const b of rest) {
    for (const [k, v] of Object.entries(b)) {
      if (blank(v)) continue;
      const cur = out[k];
      if (blank(cur)) { out[k] = v; continue; }
      if (k === "case_story" || k === "history_of_present_illness" || k === "past_history_and_medications" || k === "relevant_negative_history" || k === "follow_up_plan") {
        if (String(v) !== String(cur)) out[k] = `${cur}\n\n${v}`;
      } else if (k === "discharge_date") {
        out[k] = v; // the later pages carry the discharge
      } else if (k === "condition_at_last_note") {
        out[k] = { ...cur, ...Object.fromEntries(Object.entries(v as object).filter(([, x]) => !blank(x))) };
      } else if (k === "admission_examination") {
        out[k] = { ...Object.fromEntries(Object.entries(v as object).filter(([, x]) => !blank(x))), ...Object.fromEntries(Object.entries(cur).filter(([, x]) => !blank(x))) };
      } else if (k === "daily_progress" && Array.isArray(cur) && Array.isArray(v)) {
        const rows = cur.map((r: any) => ({ ...r }));
        for (const r of v as any[]) {
          const same = r?.date && rows.find((x: any) => x.date && normDate(x.date) === normDate(r.date));
          if (same) { if (!String(same.note ?? "").includes(String(r.note ?? ""))) same.note = `${same.note ?? ""} ${r.note ?? ""}`.trim(); }
          else rows.push(r);
        }
        out[k] = rows;
      } else if (k === "medications" && Array.isArray(cur) && Array.isArray(v)) {
        const rows = cur.map((r: any) => ({ ...r }));
        const key = (m: any) => ["drug", "dose", "route", "frequency"].map((f) => String(m?.[f] ?? "").toLowerCase().replace(/\s+/g, "")).join("|");
        for (const m of v as any[]) {
          const same = rows.find((x: any) => key(x) === key(m));
          if (same) { same.on_discharge = !!(same.on_discharge || m.on_discharge); if (m.dates && !String(same.dates ?? "").includes(m.dates)) same.dates = [same.dates, m.dates].filter(Boolean).join("; "); }
          else rows.push(m);
        }
        out[k] = rows;
      } else if (Array.isArray(cur) && Array.isArray(v)) {
        const seen = new Set(cur.map((x: unknown) => JSON.stringify(x)));
        out[k] = [...cur, ...(v as unknown[]).filter((x) => !seen.has(JSON.stringify(x)))];
      }
      // other single values (age, sex, admission_date, department): keep the first part's value
    }
  }
  return out;
}

// ---------- Handler ----------
async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const user = await getUser(req);
  if (!user) return json({ error: "Please sign in again." }, 401);
  if (regionBlocked(req)) return json({ error: REGION_MSG, code: "region" }, 451);
  if (!(await termsAccepted(user.id))) return json({ error: "Please accept the Terms of Use to continue.", code: "terms" }, 428);

  let payload: { images?: { mime: string; data: string; kind: string }[]; case_id?: string; length?: string; country?: string };
  try { payload = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const place = placeOf(req, payload);
  let system = SYSTEM;
  if (place.code !== "IN") {
    system = system
      .replace("an Indian government teaching hospital", `a teaching hospital in ${place.name}`)
      .replace("HOW INDIAN WARD NOTES ARE WRITTEN (read them this way)", "HOW WARD NOTES ARE OFTEN WRITTEN (South Asian style, common wherever doctors trained in South Asia work; read local abbreviations the same way)");
    system += `\n\nLOCAL CONVENTIONS (${place.name})\n- Dates are usually written day first (DD/MM/YYYY). A date written in the Hijri calendar is copied as written followed by "(Hijri)"; never convert it.`
      + (place.southAsia ? "" : "\n- Units: copy every unit exactly as written and never add a unit that is not written (SI units such as mmol/L, µmol/L and g/L are common here). This overrides rule 7's conventional units.");
  }
  // Summary length chosen on step 1. Detailed reads more carefully and counts as 2 patients.
  let length = ["concise", "standard", "detailed"].includes(String(payload?.length)) ? String(payload.length) : "standard";
  // Random per-patient id that links this discharge's AI calls for cost reporting. Contains no patient data.
  const caseId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(payload?.case_id ?? "")) ? String(payload.case_id) : null;

  const images = Array.isArray(payload.images) ? payload.images : [];
  if (!images.length) return json({ error: "Add at least one photo." }, 400);
  if (images.length > MAX_IMAGES) return json({ error: `Maximum ${MAX_IMAGES} photos per patient.` }, 400);
  let total = 0;
  for (const im of images) {
    if (!im || typeof im.data !== "string" || !OK_MIME.has(im.mime)) return json({ error: "Unsupported image." }, 400);
    if (im.data.length > MAX_IMAGE_B64) return json({ error: "A photo is too large." }, 400);
    total += im.data.length;
  }
  if (total > MAX_TOTAL_B64) return json({ error: "Photos are too large in total. Remove a few." }, 400);
  // Detailed is a Pro feature (the January offer counts as Pro). Free accounts are read at Standard.
  const pro = await userIsPro(user.id);
  if (!pro && length === "detailed") length = "standard";
  // Long files. Pro: read as Detailed; patients used 1–14 pages 1 (Detailed 2), 15 pages 2, 16–30 pages 3.
  // Free: read at the chosen length; 1–15 pages 1, 16–30 pages 2 (read in two halves).
  if (pro && images.length >= LONG_FILE) length = "detailed";
  const cost = images.length > LONG_FILE ? (pro ? 3 : 2) : length === "detailed" ? 2 : 1;

  // Same pages read again within an hour (e.g. the phone lost the first answer when the doctor switched
  // apps) is not charged again. Only a one-way fingerprint of the photos is stored, never the photos.
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(length + "|" + images.map((im) => im.mime + ":" + im.data).join("|")));
  const photoSig = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  let freeReread = false;
  // Detailed and 15+ page files cost several times more to read, so they are charged on every read.
  if (length !== "detailed" && images.length < LONG_FILE) try {
    const since = new Date(Date.now() - Number(env("FREE_REREAD_MINUTES", "60")) * 60e3).toISOString();
    const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/usage_events?user_id=eq.${user.id}&kind=eq.extract&ok=is.true&photo_sig=eq.${photoSig}&created_at=gt.${encodeURIComponent(since)}&select=charged`, { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    // Free only if the same pages were charged once in that hour, and only 1 free repeat (limits abuse).
    freeReread = Array.isArray(rows) && rows.some((x: any) => x.charged !== false) && rows.filter((x: any) => x.charged === false).length < Number(env("FREE_REREAD_MAX", "1"));
  } catch { /* if the check fails, charge as usual */ }

  const takeOne = async () => (await rpc("use_quota", {
    p_user: user.id, p_kind: "extract",
    p_free_limit: Number(env("FREE_MONTHLY_LIMIT", "5")),
    p_pro_limit: Number(env("PRO_MONTHLY_LIMIT", "300")),
  }))?.[0];
  const refund = () => rpc("refund_quota", { p_user: user.id, p_kind: "extract" }).catch(() => {});
  const units = freeReread ? 0 : cost;
  let q = freeReread ? { allowed: true, blocked: false, free_reread: true } as any : await takeOne();
  for (let taken = 1; q?.allowed && taken < units; taken++) {
    const qn = await takeOne();
    if (!qn?.allowed) {
      for (let i = 0; i < taken; i++) await refund();
      const left = Math.max(Number(qn?.quota ?? 0) - Number(qn?.used ?? 0) + taken, 0);
      return json({
        error: images.length >= LONG_FILE
          ? `A file of ${images.length} pages uses ${units} patients, but only ${left} left. Remove some pages or upgrade.`
          : `A Detailed summary uses ${units} patients, but only ${left} left. Choose Concise or Standard.`,
        code: "detailed_needs_2", quota: qn,
      }, 402);
    }
    q = qn;
  }
  if (q?.blocked) return json({ error: "This account has been suspended. Please contact support." }, 403);
  if (!q?.allowed) {
    return json({
      error: q?.is_pro
        ? "You have reached this month's fair-use limit."
        : "Free limit reached for this month. Upgrade to Pro to continue.",
      quota: q,
    }, 402);
  }

  // Build the request for a run of pages. Long files (16+ pages) are read in two halves at the same
  // time and merged: Flash-Lite writes about the same amount per call whatever the page count, so two
  // calls give roughly twice the detail for a 30-page file.
  const buildParts = (from: number, to: number, part = 0, of = 1) => {
    const n = to - from;
    const parts: unknown[] = [{ text: of > 1
      ? `These are pages ${from + 1}–${to} of a ${images.length}-page file from ONE patient, in order (part ${part} of ${of}; the other pages are read separately and merged afterwards). Transcribe only what is on THESE pages, in full. Fill age, sex, dates and department only if they appear on these pages.`
      : `There are ${images.length} photos from ONE patient's file, in order.` }];
    images.slice(from, to).forEach((im, i) => {
      parts.push({ text: `Photo ${from + i + 1} — ${LABELS[im.kind] ?? LABELS.other}:` });
      parts.push({ inlineData: { mimeType: im.mime, data: im.data } });
    });
    if (length === "detailed") {
      parts.push({ text: `DETAIL TARGET: ${n} pages here. Transcribe everything that is written. case_story should be roughly ${n * 80}–${n * 120} words if the pages carry that much (never pad, never summarise away detail). daily_progress: one row for every dated note, each with everything written that day (often 80–200 words per day). Every investigation value goes in its own row.` });
    }
    parts.push({ text: "Transcribe and organise these into the JSON schema, following every rule." });
    return parts;
  };
  const read = (parts: unknown[]) => callGemini({
    system: system + DETAIL_RULES[length], parts, schema: SCHEMA,
    maxTokens: Number(env("EXTRACT_MAX_TOKENS", length === "detailed" ? "60000" : "32000")),
    // Detailed reads think harder (more tokens, more careful reading of every page).
    thinkingBudget: Number(env(`EXTRACT_THINKING_BUDGET_${length.toUpperCase()}`, length === "detailed" ? "8192" : "1024")),
    thinkingLevel: env(`EXTRACT_THINKING_${length.toUpperCase()}`, length === "detailed" ? "high" : "low"),
  });

  try {
    let data: any, usage: any, model: string;
    if (images.length > LONG_FILE) {
      const half = Math.ceil(images.length / 2);
      const res = await Promise.all([read(buildParts(0, half, 1, 2)), read(buildParts(half, images.length, 2, 2))]);
      data = mergeReads(res.map((r) => r.data));
      usage = sumUsage(res.map((r) => r.usage));
      model = res[0].model;
    } else {
      ({ data, usage, model } = await read(buildParts(0, images.length)));
    }
    await logUsage({ user_id: user.id, kind: "extract", case_id: caseId, photos: images.length, length, ok: true, model, photo_sig: photoSig, charged: !freeReread, ...costOf(usage, model) });
    return json({ data: scrub(data), quota: freeReread ? null : q, free_reread: freeReread });
  } catch (e) {
    await logUsage({ user_id: user.id, kind: "extract", case_id: caseId, photos: images.length, length, ok: false, model: (e as any)?.model ?? null, charged: false, ...costOf((e as any)?.usage, (e as any)?.model ?? ""), error: String((e as Error)?.message ?? e).slice(0, 200) });
    for (let i = 0; i < units; i++) await refund();
    console.error(e);
    if (/^Gemini error: (429|5\d\d)/.test(String((e as Error)?.message ?? ""))) {
      return json({ error: "Server is experiencing high demand.", code: "busy" }, 503);
    }
    return json({ error: "Could not read the photos. Please try again." }, 502);
  }
}

// Allow the site's own domains (and anything listed in the ALLOWED_ORIGIN secret, comma-separated).
const SITE_ORIGINS = ["https://dischargeai.in", "https://www.dischargeai.in"];
function allowOrigin(origin: string | null) {
  const cfg = env("ALLOWED_ORIGIN", "*").split(",").map((s) => s.trim()).filter(Boolean);
  if (cfg.includes("*")) return "*";
  const ok = [...SITE_ORIGINS, ...cfg];
  return origin && ok.includes(origin) ? origin : SITE_ORIGINS[0];
}

Deno.serve(async (req: Request) => {
  const res = await handle(req);
  res.headers.set("Access-Control-Allow-Origin", allowOrigin(req.headers.get("origin")));
  res.headers.set("Vary", "Origin");
  return res;
});
