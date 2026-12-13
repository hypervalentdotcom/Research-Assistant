// Clients for the open scholarly APIs used by the research tools.
// Only official APIs are called. Licensed sources (Scopus, ScienceDirect, Wiley TDM,
// Web of Science, SciFinder-n, Reaxys) are listed as disabled slots: their terms forbid
// passing content through a third-party LLM, or we have no API access to test against.

const UA = "Research-Assistant/0.8 (private research assistant)";
const TIMEOUT_MS = 15000;
const SLOW_TIMEOUT_MS = 30000; // Europe PMC "core" searches often take 10-20 s.

export type Work = {
  doi?: string;
  title: string;
  authors: string[];
  year?: number;
  journal?: string;
  journal_abbrev?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  type?: string;
  cited_by?: number;
  is_oa?: boolean;
  oa_url?: string;
  abstract?: string;
  openalex_id?: string;
  pmid?: string;
  pmcid?: string;
  sources: string[];
};

function contactEmail() {
  return process.env.CONTACT_EMAIL || "";
}

async function getJson(url: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS): Promise<any> {
  const response = await fetch(url, {
    ...init,
    headers: { "User-Agent": UA, Accept: "application/json", ...(init.headers || {}) },
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`${new URL(url).host} ${response.status}: ${body.slice(0, 300)}`);
  }
  return response.json();
}

export function normalizeDoi(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^(https?:\/\/)?(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "");
}

// ---------- OpenAlex ----------

const OPENALEX = "https://api.openalex.org";

function openAlexParams(extra: Record<string, string>) {
  const params = new URLSearchParams(extra);
  const key = process.env.OPENALEX_API_KEY;
  if (key) params.set("api_key", key);
  return params;
}

function rebuildAbstract(index: Record<string, number[]> | null | undefined) {
  if (!index) return undefined;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions) words[position] = word;
  }
  const text = words.filter(Boolean).join(" ").trim();
  return text || undefined;
}

function fromOpenAlex(work: any): Work {
  const biblio = work?.biblio ?? {};
  const pages = biblio.first_page
    ? biblio.last_page && biblio.last_page !== biblio.first_page
      ? `${biblio.first_page}–${biblio.last_page}`
      : String(biblio.first_page)
    : undefined;
  return {
    doi: work?.doi ? normalizeDoi(work.doi) : undefined,
    title: work?.title || work?.display_name || "Untitled",
    authors: (work?.authorships ?? []).map((a: any) => a?.author?.display_name).filter(Boolean),
    year: work?.publication_year ?? undefined,
    journal: work?.primary_location?.source?.display_name ?? undefined,
    volume: biblio.volume ?? undefined,
    issue: biblio.issue ?? undefined,
    pages,
    type: work?.type ?? undefined,
    cited_by: work?.cited_by_count ?? undefined,
    is_oa: work?.open_access?.is_oa ?? undefined,
    oa_url: work?.open_access?.oa_url ?? undefined,
    abstract: rebuildAbstract(work?.abstract_inverted_index),
    openalex_id: work?.id ? String(work.id).replace("https://openalex.org/", "") : undefined,
    pmid: work?.ids?.pmid ? String(work.ids.pmid).replace(/\D/g, "") : undefined,
    pmcid: work?.ids?.pmcid ? String(work.ids.pmcid).split("/").pop() : undefined,
    sources: ["openalex"],
  };
}

export async function openAlexSearch(opts: {
  query: string;
  from_year?: number;
  to_year?: number;
  oa_only?: boolean;
  sort?: "relevance" | "cited" | "recent";
  limit: number;
}): Promise<Work[]> {
  const filters: string[] = [];
  if (opts.from_year) filters.push(`from_publication_date:${opts.from_year}-01-01`);
  if (opts.to_year) filters.push(`to_publication_date:${opts.to_year}-12-31`);
  if (opts.oa_only) filters.push("is_oa:true");
  const params = openAlexParams({ search: opts.query, per_page: String(opts.limit) });
  if (filters.length) params.set("filter", filters.join(","));
  if (opts.sort === "cited") params.set("sort", "cited_by_count:desc");
  if (opts.sort === "recent") params.set("sort", "publication_date:desc");
  const data = await getJson(`${OPENALEX}/works?${params}`);
  return (data?.results ?? []).map(fromOpenAlex);
}

export async function openAlexByDoi(doi: string): Promise<{ work: Work; raw: any } | null> {
  const raw = await getJson(`${OPENALEX}/works/doi:${encodeURIComponent(doi)}?${openAlexParams({})}`);
  return raw ? { work: fromOpenAlex(raw), raw } : null;
}

export async function openAlexCiting(openalexId: string, limit: number, sort: "cited" | "recent") {
  const params = openAlexParams({
    filter: `cites:${openalexId}`,
    per_page: String(limit),
    sort: sort === "cited" ? "cited_by_count:desc" : "publication_date:desc",
  });
  const data = await getJson(`${OPENALEX}/works?${params}`);
  return { total: data?.meta?.count ?? 0, works: (data?.results ?? []).map(fromOpenAlex) as Work[] };
}

export async function openAlexByIds(ids: string[]): Promise<Work[]> {
  const out: Work[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50).map((id) => id.replace("https://openalex.org/", ""));
    const params = openAlexParams({ filter: `openalex_id:${chunk.join("|")}`, per_page: "50" });
    const data = await getJson(`${OPENALEX}/works?${params}`);
    out.push(...(data?.results ?? []).map(fromOpenAlex));
  }
  return out;
}

// ---------- Crossref ----------

export async function crossrefByDoi(doi: string): Promise<any | null> {
  const mailto = contactEmail();
  const query = mailto ? `?mailto=${encodeURIComponent(mailto)}` : "";
  const data = await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}${query}`);
  return data?.message ?? null;
}

function crossrefDate(message: any): number | undefined {
  const parts =
    message?.["published-print"]?.["date-parts"]?.[0] ||
    message?.["published-online"]?.["date-parts"]?.[0] ||
    message?.issued?.["date-parts"]?.[0];
  return parts?.[0] ?? undefined;
}

function decodeEntities(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&");
}

function stripTags(text: string) {
  return decodeEntities(text.replace(/<[^>]+>/g, ""))
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function fromCrossref(message: any): Work {
  return {
    doi: message?.DOI ? normalizeDoi(message.DOI) : undefined,
    title: stripTags(message?.title?.[0] || "Untitled"),
    authors: (message?.author ?? [])
      .map((a: any) => a?.name || [a?.given, a?.family].filter(Boolean).join(" "))
      .filter(Boolean),
    year: crossrefDate(message),
    journal: message?.["container-title"]?.[0] ?? undefined,
    journal_abbrev: message?.["short-container-title"]?.[0] ?? undefined,
    volume: message?.volume ?? undefined,
    issue: message?.issue ?? undefined,
    pages: message?.page ? String(message.page).replace("-", "–") : message?.["article-number"] ?? undefined,
    type: message?.type ?? undefined,
    cited_by: message?.["is-referenced-by-count"] ?? undefined,
    abstract: message?.abstract ? stripTags(message.abstract) : undefined,
    sources: ["crossref"],
  };
}

// ---------- Europe PMC ----------

const EPMC = "https://www.ebi.ac.uk/europepmc/webservices/rest";

function fromEuropePmc(row: any): Work {
  return {
    doi: row?.doi ? normalizeDoi(row.doi) : undefined,
    title: stripTags(row?.title || "Untitled").replace(/\.$/, ""),
    authors: (row?.authorList?.author ?? []).map((a: any) => a?.fullName).filter(Boolean),
    year: row?.pubYear ? Number(row.pubYear) : undefined,
    journal: row?.journalInfo?.journal?.title ?? row?.journalTitle ?? undefined,
    journal_abbrev: row?.journalInfo?.journal?.isoabbreviation ?? undefined,
    volume: row?.journalInfo?.volume ?? undefined,
    issue: row?.journalInfo?.issue ?? undefined,
    pages: row?.pageInfo ?? undefined,
    cited_by: row?.citedByCount ?? undefined,
    is_oa: row?.isOpenAccess === "Y",
    abstract: row?.abstractText ? stripTags(row.abstractText) : undefined,
    pmid: row?.pmid ?? undefined,
    pmcid: row?.pmcid ?? undefined,
    sources: ["europepmc"],
  };
}

export async function europePmcSearch(opts: {
  query: string;
  from_year?: number;
  to_year?: number;
  oa_only?: boolean;
  limit: number;
}): Promise<Work[]> {
  let query = opts.query;
  if (opts.from_year || opts.to_year) {
    query += ` AND PUB_YEAR:[${opts.from_year ?? 1800} TO ${opts.to_year ?? 3000}]`;
  }
  if (opts.oa_only) query += " AND OPEN_ACCESS:y";
  const params = new URLSearchParams({
    query,
    format: "json",
    resultType: "core",
    pageSize: String(opts.limit),
  });
  const data = await getJson(`${EPMC}/search?${params}`, {}, SLOW_TIMEOUT_MS);
  return (data?.resultList?.result ?? []).map(fromEuropePmc);
}

export async function europePmcByDoi(doi: string): Promise<Work | null> {
  const params = new URLSearchParams({ query: `DOI:"${doi}"`, format: "json", resultType: "core" });
  const data = await getJson(`${EPMC}/search?${params}`, {}, SLOW_TIMEOUT_MS);
  const row = data?.resultList?.result?.[0];
  return row ? fromEuropePmc(row) : null;
}

function jatsToText(xml: string) {
  const body = xml.match(/<body[\s\S]*<\/body>/i)?.[0] ?? xml;
  return body
    .replace(/<title>/gi, "\n\n## ")
    .replace(/<\/(p|title|sec|caption)>/gi, "\n")
    .replace(/<xref[^>]*>([\s\S]*?)<\/xref>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .replace(/([^\n])\n(?!\n|## )/g, "$1 ")
    .trim();
}

export async function europePmcFullText(pmcid: string): Promise<string | null> {
  const response = await fetch(`${EPMC}/${encodeURIComponent(pmcid)}/fullTextXML`, {
    headers: { "User-Agent": UA },
    cache: "no-store",
    signal: AbortSignal.timeout(SLOW_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return jatsToText(await response.text());
}

// ---------- Springer Nature Open Access API (CC BY content only) ----------

export async function springerOpenAccessFullText(doi: string): Promise<{ text: string; license?: string } | null> {
  const key = process.env.SPRINGER_API_KEY;
  if (!key) return null;
  const params = new URLSearchParams({ q: `doi:${doi}`, api_key: key });
  const response = await fetch(`https://api.springernature.com/openaccess/jats?${params}`, {
    headers: { "User-Agent": UA },
    cache: "no-store",
    signal: AbortSignal.timeout(SLOW_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const xml = await response.text();
  if (!/<article[\s>]/.test(xml)) return null;
  const license = xml.match(/<license[^>]*xlink:href="([^"]+)"/)?.[1];
  return { text: jatsToText(xml), license };
}

// ---------- Unpaywall ----------

export async function unpaywall(doi: string): Promise<any | null> {
  const email = contactEmail();
  if (!email) throw new Error("Unpaywall needs CONTACT_EMAIL to be set on the server.");
  return getJson(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(email)}`);
}

// ---------- PubChem ----------

const PUG = "https://pubchem.ncbi.nlm.nih.gov/rest/pug";
const PUG_VIEW = "https://pubchem.ncbi.nlm.nih.gov/rest/pug_view";

export async function pubchemCid(identifier: string, kind: "auto" | "name" | "cas" | "smiles" | "inchikey" | "cid") {
  const value = identifier.trim();
  let resolved = kind;
  if (kind === "auto") {
    if (/^\d+$/.test(value)) resolved = "cid";
    else if (/^\d{2,7}-\d{2}-\d$/.test(value)) resolved = "cas";
    else if (/^[A-Z]{14}-[A-Z]{10}-[A-Z]$/.test(value)) resolved = "inchikey";
    else if (!/\s/.test(value) && (/[=#\[\]()@\\/]/.test(value) || /^(Cl|Br|[BCNOSPFI]|[cnosp]|\d)+$/.test(value)))
      resolved = "smiles";
    else resolved = "name";
  }
  if (resolved === "cid") return { cid: Number(value), resolved_as: "cid" };
  let url: string;
  let init: RequestInit = {};
  if (resolved === "smiles") {
    url = `${PUG}/compound/smiles/cids/JSON`;
    init = {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ smiles: value }).toString(),
    };
  } else if (resolved === "inchikey") {
    url = `${PUG}/compound/inchikey/${encodeURIComponent(value)}/cids/JSON`;
  } else {
    // CAS numbers are resolved through the synonym (name) table.
    url = `${PUG}/compound/name/${encodeURIComponent(value)}/cids/JSON`;
  }
  const data = await getJson(url, init);
  const cid = data?.IdentifierList?.CID?.[0];
  return cid ? { cid: Number(cid), resolved_as: resolved } : null;
}

function viewStrings(section: any): string[] {
  const out: string[] = [];
  const walk = (node: any) => {
    if (!node) return;
    for (const info of node.Information ?? []) {
      const swm = info?.Value?.StringWithMarkup;
      if (Array.isArray(swm)) {
        for (const s of swm) if (s?.String) out.push(String(s.String));
      } else if (Array.isArray(info?.Value?.Number)) {
        out.push(`${info.Value.Number.join(", ")}${info.Value.Unit ? " " + info.Value.Unit : ""}`);
      }
    }
    for (const child of node.Section ?? []) walk(child);
  };
  walk(section);
  return out;
}

async function pubchemHeading(cid: number, heading: string): Promise<string[]> {
  try {
    const data = await getJson(`${PUG_VIEW}/data/compound/${cid}/JSON?heading=${encodeURIComponent(heading)}`);
    const record = data?.Record;
    if (!record) return [];
    const all: string[] = [];
    for (const section of record.Section ?? []) all.push(...viewStrings(section));
    return [...new Set(all)];
  } catch {
    return [];
  }
}

export async function pubchemInfo(cid: number) {
  const props =
    "IUPACName,Title,MolecularFormula,MolecularWeight,ExactMass,SMILES,ConnectivitySMILES,InChI,InChIKey,XLogP,TPSA,HBondDonorCount,HBondAcceptorCount";
  const [propData, synData, ghs, mp, bp, density] = await Promise.all([
    getJson(`${PUG}/compound/cid/${cid}/property/${props}/JSON`),
    getJson(`${PUG}/compound/cid/${cid}/synonyms/JSON`).catch(() => null),
    pubchemHeading(cid, "GHS Classification"),
    pubchemHeading(cid, "Melting Point"),
    pubchemHeading(cid, "Boiling Point"),
    pubchemHeading(cid, "Density"),
  ]);
  const p = propData?.PropertyTable?.Properties?.[0] ?? {};
  const synonyms: string[] = synData?.InformationList?.Information?.[0]?.Synonym ?? [];
  const cas = synonyms.filter((s) => /^\d{2,7}-\d{2}-\d$/.test(s));
  const hazardByCode = new Map<string, string>();
  for (const s of ghs) {
    const code = s.match(/^(H\d{3}[A-Za-z]*)/)?.[1];
    if (code && !hazardByCode.has(code)) hazardByCode.set(code, s.replace(/\s*\(\d+(\.\d+)?%\)/, ""));
  }
  const hazardStatements = [...hazardByCode.values()];
  const signal = ghs.find((s) => /^(Danger|Warning)$/.test(s));
  return {
    cid,
    name: p.Title,
    iupac_name: p.IUPACName,
    cas: [...new Set(cas)].slice(0, 3),
    formula: p.MolecularFormula,
    molecular_weight: p.MolecularWeight ? Number(p.MolecularWeight) : undefined,
    exact_mass: p.ExactMass ? Number(p.ExactMass) : undefined,
    smiles: p.SMILES,
    connectivity_smiles: p.ConnectivitySMILES,
    inchi: p.InChI,
    inchikey: p.InChIKey,
    xlogp: p.XLogP,
    tpsa: p.TPSA,
    hbond_donors: p.HBondDonorCount,
    hbond_acceptors: p.HBondAcceptorCount,
    synonyms: synonyms.slice(0, 10),
    ghs: { signal_word: signal, hazard_statements: [...new Set(hazardStatements)].slice(0, 20) },
    melting_point: mp.slice(0, 5),
    boiling_point: bp.slice(0, 5),
    density: density.slice(0, 3),
    url: `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}`,
    source: "PubChem (NCBI)",
  };
}

// ---------- Merging and formatting ----------

export function mergeWorks(lists: Work[][]): Work[] {
  const byKey = new Map<string, Work>();
  const order: string[] = [];
  for (const list of lists) {
    for (const work of list) {
      const key = work.doi || `title:${work.title.toLowerCase().replace(/\W+/g, "")}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...work });
        order.push(key);
        continue;
      }
      for (const [field, value] of Object.entries(work)) {
        if (field === "sources") continue;
        if ((existing as any)[field] === undefined || (existing as any)[field] === "") (existing as any)[field] = value;
      }
      existing.sources = [...new Set([...existing.sources, ...work.sources])];
      if (work.cited_by !== undefined) existing.cited_by = Math.max(existing.cited_by ?? 0, work.cited_by);
    }
  }
  return order.map((key) => byKey.get(key)!);
}

function initials(fullName: string) {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return fullName;
  const last = parts.pop()!;
  const given = parts
    .map((p) =>
      p
        .split("-")
        .map((h) => (h ? `${h[0].toUpperCase()}.` : ""))
        .join("-"),
    )
    .join(" ");
  return `${given} ${last}`;
}

// Crossref and PubMed give abbreviations without dots ("Angew Chem Int Ed"). A word gets a dot
// when it is a strict prefix of the matching word of the full title ("Angew" -> "Angewandte").
export function dottedAbbrev(abbrev?: string, full?: string) {
  if (!abbrev) return undefined;
  if (abbrev.includes(".") || !full) return abbrev;
  const fullWords = full.split(/[\s-]+/).map((w) => w.toLowerCase());
  let cursor = 0;
  const words = abbrev.replace(/\s+Engl$/, "").split(/\s+/);
  return words
    .map((word) => {
      const lower = word.toLowerCase();
      for (let i = cursor; i < fullWords.length; i++) {
        if (fullWords[i].startsWith(lower)) {
          cursor = i + 1;
          return fullWords[i].length > lower.length ? `${word}.` : word;
        }
      }
      return word;
    })
    .join(" ");
}

// Angewandte Chemie reference style: "A. B. Author, C. Author, Angew. Chem. Int. Ed. 2019, 58, 17118–17129."
export function formatAngewandte(work: Work) {
  const authors = work.authors.map(initials);
  const authorText = authors.length > 10 ? `${authors.slice(0, 10).join(", ")} et al.` : authors.join(", ");
  const journal = dottedAbbrev(work.journal_abbrev, work.journal) || work.journal || "";
  const parts = [[journal, work.year ? String(work.year) : ""].filter(Boolean).join(" "), work.volume || "", work.pages || ""]
    .filter(Boolean)
    .join(", ");
  const text = [authorText, parts].filter(Boolean).join(", ");
  return `${text}${text.endsWith(".") ? "" : "."}${work.doi ? ` https://doi.org/${work.doi}` : ""}`;
}

// ---------- Source registry ----------

export function sourceStatus() {
  const has = (name: string) => Boolean(process.env[name]);
  return {
    active: [
      { id: "openalex", name: "OpenAlex", use: "search, metadata, citations", key: has("OPENALEX_API_KEY") ? "set" : "missing (works on a small shared budget)" },
      { id: "crossref", name: "Crossref", use: "authoritative DOI metadata", key: "none needed", contact_email: has("CONTACT_EMAIL") },
      { id: "europepmc", name: "Europe PMC", use: "search, abstracts, open access full text", key: "none needed" },
      { id: "unpaywall", name: "Unpaywall", use: "legal open access copies", key: has("CONTACT_EMAIL") ? "email set" : "missing CONTACT_EMAIL" },
      { id: "pubchem", name: "PubChem", use: "substance data, GHS", key: "none needed" },
      { id: "springer_oa", name: "Springer Nature Open Access API", use: "full text of CC BY articles", key: has("SPRINGER_API_KEY") ? "set" : "missing SPRINGER_API_KEY (tool skips it)" },
      { id: "zotero", name: "Zotero Web API", use: "your library", write: has("ZOTERO_WRITE_API_KEY") ? "enabled" : "disabled (no ZOTERO_WRITE_API_KEY)" },
    ],
    disabled: [
      { id: "scopus", name: "Scopus / ScienceDirect (Elsevier)", reason: "Elsevier terms forbid processing their content through public LLM tools; the API agreement only allows AI in a closed hosted environment." },
      { id: "wiley_tdm", name: "Wiley TDM", reason: "Wiley licence forbids sending subscribed content to third-party generative AI without written permission." },
      { id: "web_of_science", name: "Web of Science (Clarivate)", reason: "AI use of the data needs a signed AI addendum with Clarivate." },
      { id: "springer_subscribed", name: "Springer Nature (subscribed content)", reason: "AI use under the TDM licence is unclear; only the CC BY open access API is used." },
      { id: "nist_webbook", name: "NIST Chemistry WebBook", reason: "No official API; using it would mean scraping." },
      { id: "scifinder_n", name: "SciFinder-n (CAS)", reason: "Needs a CAS Search API access licence (ask the library or help@cas.org). Not wired until it can be tested." },
      { id: "reaxys", name: "Reaxys", reason: "Not subscribed. Not wired." },
    ],
  };
}

// DOI -> PMCID through Europe PMC "lite" search (much faster than "core").
export async function europePmcPmcidByDoi(doi: string): Promise<string | null> {
  const params = new URLSearchParams({ query: `DOI:"${doi}"`, format: "json", resultType: "lite" });
  const data = await getJson(`${EPMC}/search?${params}`, {}, TIMEOUT_MS);
  return data?.resultList?.result?.[0]?.pmcid ?? null;
}

// PMID -> DOI through Europe PMC (MEDLINE source).
export async function europePmcDoiByPmid(pmid: string): Promise<string | null> {
  const params = new URLSearchParams({ query: `EXT_ID:${pmid} AND SRC:MED`, format: "json", resultType: "lite" });
  const data = await getJson(`${EPMC}/search?${params}`, {}, SLOW_TIMEOUT_MS);
  const doi = data?.resultList?.result?.[0]?.doi;
  return doi ? normalizeDoi(String(doi)) : null;
}

// Downloads a file for zotero_attach_pdf: https only, 30 s timeout, 40 MB cap.
export async function downloadFile(url: string, maxBytes = 40 * 1024 * 1024): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (!/^https:\/\//i.test(url)) return null;
  const response = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/pdf,*/*;q=0.5" },
    redirect: "follow",
    cache: "no-store",
    signal: AbortSignal.timeout(SLOW_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) throw new Error(`${new URL(url).host} ${response.status}`);
  if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("file larger than 40 MB");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("file larger than 40 MB");
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return { bytes, contentType: response.headers.get("content-type") || "" };
}

// PMC Open Access subset on AWS (official NLM open data, s3://pmc-oa-opendata): direct PDF of OA articles,
// with an explicit licence. Publisher sites often refuse server downloads; this source does not.
const PMC_OA = "https://pmc-oa-opendata.s3.amazonaws.com";

export async function pmcOpenAccessPdf(pmcid: string): Promise<{ url: string; license?: string; version: string } | null> {
  const id = pmcid.toUpperCase().startsWith("PMC") ? pmcid.toUpperCase() : `PMC${pmcid}`;
  if (!/^PMC\d+$/.test(id)) return null;
  let found: any = null;
  for (let version = 1; version <= 5; version++) {
    const response = await fetch(`${PMC_OA}/metadata/${id}.${version}.json`, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) break;
    found = await response.json();
  }
  const pdf = typeof found?.pdf_url === "string" ? found.pdf_url.match(/^s3:\/\/pmc-oa-opendata\/([^?]+)/)?.[1] : null;
  if (!pdf || found?.is_retracted) return null;
  return { url: `${PMC_OA}/${pdf}`, license: found.license_code || undefined, version: found.is_manuscript ? "acceptedVersion" : "publishedVersion" };
}
