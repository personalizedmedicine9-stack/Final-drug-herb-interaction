import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

// ─── Types ────────────────────────────────────────────────────────────────────

interface StudyResult {
  title: string;
  source: "PubMed";
  pubmedLink: string;
  pmid: string;
  doi?: string;
  doiLink?: string;
  journal: string;
  pubYear: string;
  authors: string[];
  abstract: string;
  citationCount: number;
  studyType: string;
  evidenceLevel: "High" | "Moderate" | "Low";
  journalQuality: "High-impact journal" | "Medium-impact journal" | "Low/uncertain quality";
  relevanceLabel: "HIGH" | "MEDIUM" | "LOW";
  relevanceScore: number;
  compositeScore: number;
  fdaWarnings: string[];
}

interface FdaDrugData {
  warnings: string[];
  interactions: string[];
  brandNames: string[];
}

interface SearchResponse {
  results: StudyResult[];
  total: number;
  sourcesUsed: string[];
  fdaData: FdaDrugData | null;
  topCitationCount: number;
  fromCache: boolean;
  error?: string;
}

// ─── Herb alias expansion ─────────────────────────────────────────────────────

const HERB_ALIASES: Record<string, string[]> = {
  "ginkgo biloba": ["ginkgo", "EGb 761"],
  "ginseng": ["panax ginseng", "asian ginseng", "korean ginseng", "american ginseng", "ginsenoside"],
  "curcumin": ["curcumin", "turmeric", "curcuma longa", "diferuloylmethane"],
  "st. john's wort": ["hypericum perforatum", "saint john's wort", "hypericin", "hyperforin", "st john wort"],
  "garlic": ["allium sativum", "allicin"],
  "echinacea": ["echinacea purpurea", "echinacea angustifolia", "coneflower"],
  "valerian": ["valeriana officinalis"],
  "milk thistle": ["silybum marianum", "silymarin"],
  "kava": ["piper methysticum", "kavalactone"],
  "black cohosh": ["actaea racemosa", "cimicifuga"],
  "ginger": ["zingiber officinale", "gingerol"],
  "licorice": ["glycyrrhiza glabra", "glycyrrhizin"],
  "green tea": ["camellia sinensis", "epigallocatechin", "egcg"],
  "berberine": ["berberis vulgaris"],
  "ashwagandha": ["withania somnifera", "withanolide"],
};

function expandHerb(herb: string): string[] {
  const lower = herb.toLowerCase();
  for (const [canonical, aliases] of Object.entries(HERB_ALIASES)) {
    if (lower.includes(canonical) || aliases.some((a) => lower.includes(a.toLowerCase()))) {
      return [canonical, ...aliases];
    }
  }
  return [herb];
}

// Broad query expansion — adds pharmacology synonyms
function expandDrug(drug: string): string[] {
  return [drug];
}

function buildCacheKey(drug: string, herb: string): string {
  return `${drug.toLowerCase().trim()}::${herb.toLowerCase().trim()}`;
}

// ─── Journal classification ───────────────────────────────────────────────────

const HIGH_IMPACT_JOURNALS = [
  "new england journal of medicine", "nejm", "lancet", "jama", "bmj",
  "nature", "science", "cell", "annals of internal medicine",
  "circulation", "journal of the american college of cardiology",
  "clinical pharmacology", "british journal of clinical pharmacology",
  "european journal of clinical pharmacology", "drug metabolism",
  "pharmacotherapy", "journal of clinical pharmacology",
  "phytomedicine", "journal of ethnopharmacology",
  "american journal of medicine", "archives of internal medicine",
  "clinical pharmacokinetics", "drug safety", "drug metabolism and disposition",
  "british journal of pharmacology",
];

const MEDIUM_IMPACT_JOURNALS = [
  "plos", "evidence-based complementary", "complementary therapies",
  "alternative medicine", "integrative medicine", "herbal medicine",
  "natural product", "phytotherapy", "pharmacognosy",
  "journal of herbal pharmacotherapy", "plants",
  "frontiers in pharmacology", "molecules", "nutrients",
  "international journal of molecular sciences", "biomedicines",
];

function classifyJournalQuality(journal: string): StudyResult["journalQuality"] {
  const lower = journal.toLowerCase();
  if (HIGH_IMPACT_JOURNALS.some((j) => lower.includes(j))) return "High-impact journal";
  if (MEDIUM_IMPACT_JOURNALS.some((j) => lower.includes(j))) return "Medium-impact journal";
  return "Low/uncertain quality";
}

// ─── Study type detection ─────────────────────────────────────────────────────

function classifyStudyType(title: string, abstract: string): string {
  const text = (title + " " + abstract).toLowerCase();
  if (text.includes("meta-analysis") || text.includes("meta analysis")) return "Meta-analysis";
  if (text.includes("systematic review")) return "Systematic Review";
  if (text.includes("randomized controlled") || text.includes("randomised controlled") || /\brct\b/.test(text)) return "Randomized Controlled Trial";
  if (text.includes("cohort study") || text.includes("prospective study") || text.includes("retrospective study")) return "Cohort Study";
  if (text.includes("case-control") || text.includes("case control")) return "Case-Control";
  if (text.includes("case report") || text.includes("case series")) return "Case Report";
  if (text.includes("narrative review") || text.includes("literature review")) return "Narrative Review";
  if (/\brat\b|\brats\b|\bmice\b|\bmouse\b|\bmurine\b|\brodent\b|\bin vivo\b/.test(text)) return "Animal Study";
  if (text.includes("in vitro") || text.includes("cell line") || text.includes("cell culture")) return "In Vitro";
  if (text.includes("pharmacokinetic") || text.includes("cyp") || /\benzyme\b/.test(text) || text.includes("mechanism")) return "Mechanistic Study";
  return "Narrative Review";
}

function classifyEvidenceLevel(studyType: string): StudyResult["evidenceLevel"] {
  if (["Meta-analysis", "Systematic Review", "Randomized Controlled Trial"].includes(studyType)) return "High";
  if (["Cohort Study", "Case-Control"].includes(studyType)) return "Moderate";
  return "Low";
}

// ─── Scoring ──────────────────────────────────────────────────────────────────

const CURRENT_YEAR = 2026;

function scoreRelevance(title: string, abstract: string, drug: string, herb: string): number {
  const tl = title.toLowerCase();
  const al = abstract.toLowerCase();
  const dl = drug.toLowerCase();
  const herbTerms = expandHerb(herb).map((t) => t.toLowerCase());
  let s = 0;
  if (tl.includes(dl)) s += 40;
  if (herbTerms.some((t) => tl.includes(t))) s += 40;
  if (tl.includes("interaction")) s += 20;
  if (tl.includes("pharmacokinetic")) s += 10;
  if (al.includes(dl)) s += 15;
  if (herbTerms.some((t) => al.includes(t))) s += 15;
  if (al.includes("interaction")) s += 5;
  return s;
}

function labelRelevance(score: number): StudyResult["relevanceLabel"] {
  if (score >= 90) return "HIGH";
  if (score >= 40) return "MEDIUM";
  return "LOW";
}

// Composite score weighing study type + citation count + recency
const STUDY_TYPE_SCORE: Record<string, number> = {
  "Meta-analysis": 50,
  "Systematic Review": 45,
  "Randomized Controlled Trial": 40,
  "Cohort Study": 30,
  "Case-Control": 25,
  "Pharmacology Study": 20,
  "Case Report": 15,
  "Mechanistic Study": 15,
  "Animal Study": 10,
  "Narrative Review": 10,
  "In Vitro": 8,
};

function compositeScore(
  studyType: string,
  citationCount: number,
  pubYear: string,
  relevanceScore: number
): number {
  // Study type component (max 50)
  const typeScore = STUDY_TYPE_SCORE[studyType] ?? 10;

  // Citation component — log scale, max 30
  const citScore = citationCount > 0 ? Math.min(30, Math.log10(citationCount + 1) * 15) : 0;

  // Recency component — max 10
  const year = parseInt(pubYear) || 0;
  const age = year > 0 ? Math.max(0, CURRENT_YEAR - year) : 20;
  const recencyScore = age <= 2 ? 10 : age <= 5 ? 7 : age <= 10 ? 4 : age <= 15 ? 2 : 0;

  // Relevance component — max 10
  const relScore = Math.min(10, relevanceScore / 14);

  return Math.round(typeScore + citScore + recencyScore + relScore);
}

// ─── PubMed ───────────────────────────────────────────────────────────────────

interface RawArticle {
  pmid: string;
  title: string;
  journal: string;
  pubYear: string;
  authors: string[];
  abstract: string;
}

async function fetchPubMedIds(drug: string, herb: string): Promise<string[]> {
  const herbTerms = expandHerb(herb);
  const drugTerms = expandDrug(drug);

  // Primary query: drug + herb + interaction terms
  const herbQuery = herbTerms.map((t) => `"${t}"[Title/Abstract]`).join(" OR ");
  const drugQuery = drugTerms.map((t) => `"${t}"[Title/Abstract]`).join(" OR ");
  const interactionTerms = `(interaction[Title/Abstract] OR pharmacokinetic[Title/Abstract] OR adverse[Title/Abstract] OR herb-drug[Title/Abstract] OR drug-herb[Title/Abstract] OR clinical[Title/Abstract])`;

  const primaryQuery = encodeURIComponent(
    `(${drugQuery} OR "${drug}"[MeSH Terms]) AND (${herbQuery} OR "${herb}"[MeSH Terms]) AND ${interactionTerms}`
  );
  const primaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${primaryQuery}&retmax=25&retmode=json&sort=relevance`;

  const res = await fetch(primaryUrl, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
  if (!res.ok) return [];
  const data = await res.json();
  const primaryIds: string[] = data?.esearchresult?.idlist ?? [];

  // Broad fallback: if < 5 results, try a looser query
  if (primaryIds.length < 5) {
    const broadQuery = encodeURIComponent(`"${drug}" AND "${herb}"`);
    const broadUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${broadQuery}&retmax=15&retmode=json&sort=relevance`;
    const broadRes = await fetch(broadUrl, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
    if (broadRes.ok) {
      const broadData = await broadRes.json();
      const broadIds: string[] = broadData?.esearchresult?.idlist ?? [];
      // Merge without duplicates
      const merged = [...new Set([...primaryIds, ...broadIds])];
      return merged.slice(0, 30);
    }
  }

  return primaryIds;
}

async function fetchPubMedDetails(ids: string[]): Promise<RawArticle[]> {
  if (!ids.length) return [];
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${ids.join(",")}&retmode=xml`;
  const res = await fetch(url, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
  if (!res.ok) return [];
  const xml = await res.text();
  return parsePubMedXML(xml);
}

function parsePubMedXML(xml: string): RawArticle[] {
  const articles: RawArticle[] = [];
  const chunks = xml.match(/<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g) ?? [];
  for (const chunk of chunks) {
    const pmid = chunk.match(/<PMID[^>]*>(\d+)<\/PMID>/)?.[1] ?? "";
    const title = chunk.match(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/)?.[1]?.replace(/<[^>]+>/g, "").trim() ?? "";
    const journal =
      chunk.match(/<ISOAbbreviation>([\s\S]*?)<\/ISOAbbreviation>/)?.[1]?.replace(/<[^>]+>/g, "").trim() ??
      chunk.match(/<Journal>[\s\S]*?<Title>([\s\S]*?)<\/Title>/)?.[1]?.replace(/<[^>]+>/g, "").trim() ??
      "";
    const pubYear = chunk.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/)?.[1] ?? "";
    const authors = [...chunk.matchAll(/<LastName>([\s\S]*?)<\/LastName>/g)].slice(0, 6).map((m) => m[1].trim());
    const abstractParts = [...chunk.matchAll(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g)];
    const abstract = abstractParts.map((m) => m[1].replace(/<[^>]+>/g, "").trim()).join(" ");
    if (pmid && title) articles.push({ pmid, title, journal, pubYear, authors, abstract });
  }
  return articles;
}

// ─── CrossRef ─────────────────────────────────────────────────────────────────

async function fetchDoi(title: string): Promise<string | undefined> {
  try {
    const q = encodeURIComponent(title.slice(0, 120));
    const url = `https://api.crossref.org/works?query.title=${q}&rows=1&select=DOI,title&mailto=research@example.com`;
    const res = await fetch(url, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
    if (!res.ok) return undefined;
    const data = await res.json();
    const item = data?.message?.items?.[0];
    if (!item?.DOI) return undefined;
    const returned = (item.title?.[0] ?? "").toLowerCase();
    const words = title.toLowerCase().split(/\s+/).slice(0, 8);
    if (words.filter((w) => returned.includes(w)).length < 4) return undefined;
    return item.DOI as string;
  } catch {
    return undefined;
  }
}

// ─── OpenAlex ─────────────────────────────────────────────────────────────────

async function fetchCitations(doi?: string, title?: string): Promise<number> {
  try {
    let url: string;
    if (doi) {
      url = `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=cited_by_count`;
      const res = await fetch(url, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
      if (!res.ok) return 0;
      return (await res.json())?.cited_by_count ?? 0;
    }
    if (title) {
      url = `https://api.openalex.org/works?filter=title.search:${encodeURIComponent(title.slice(0, 100))}&select=cited_by_count&per_page=1`;
      const res = await fetch(url, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
      if (!res.ok) return 0;
      return (await res.json())?.results?.[0]?.cited_by_count ?? 0;
    }
    return 0;
  } catch {
    return 0;
  }
}

// ─── OpenFDA ──────────────────────────────────────────────────────────────────

async function fetchFdaData(drug: string): Promise<FdaDrugData | null> {
  try {
    const q = encodeURIComponent(drug);
    const url = `https://api.fda.gov/drug/label.json?search=openfda.generic_name:"${q}"+openfda.brand_name:"${q}"&limit=1`;
    const res = await fetch(url, { headers: { "User-Agent": "DrugHerbResearchPlatform/3.0" } });
    if (!res.ok) return null;
    const data = await res.json();
    const result = data?.results?.[0];
    if (!result) return null;

    const warnings: string[] = [];
    if (result.boxed_warning) {
      warnings.push(...(result.boxed_warning as string[]).slice(0, 1).map((w: string) => "BOXED WARNING: " + w.slice(0, 400)));
    }
    if (result.warnings) {
      warnings.push(...(result.warnings as string[]).slice(0, 2).map((w: string) => w.slice(0, 400)));
    }
    const interactions: string[] = result.drug_interactions
      ? (result.drug_interactions as string[]).slice(0, 2).map((i: string) => i.slice(0, 400))
      : [];
    const brandNames: string[] = result.openfda?.brand_name?.slice(0, 4) ?? [];

    return { warnings, interactions, brandNames };
  } catch {
    return null;
  }
}

// ─── Article enrichment ───────────────────────────────────────────────────────

async function enrichArticle(
  article: RawArticle,
  drug: string,
  herb: string,
  fdaWarnings: string[]
): Promise<StudyResult> {
  const studyType = classifyStudyType(article.title, article.abstract);
  const relevanceScore = scoreRelevance(article.title, article.abstract, drug, herb);

  const [doi, citationCount] = await Promise.all([
    fetchDoi(article.title),
    fetchCitations(undefined, article.title),
  ]);

  const cs = compositeScore(studyType, citationCount, article.pubYear, relevanceScore);

  return {
    title: article.title,
    source: "PubMed",
    pubmedLink: `https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`,
    pmid: article.pmid,
    doi,
    doiLink: doi ? `https://doi.org/${doi}` : undefined,
    journal: article.journal || "Unknown Journal",
    pubYear: article.pubYear,
    authors: article.authors,
    abstract: article.abstract,
    citationCount,
    studyType,
    evidenceLevel: classifyEvidenceLevel(studyType),
    journalQuality: classifyJournalQuality(article.journal),
    relevanceLabel: labelRelevance(relevanceScore),
    relevanceScore,
    compositeScore: cs,
    fdaWarnings,
  };
}

// ─── Main handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const { drug, herb } = await req.json();

    if (!drug?.trim() || !herb?.trim()) {
      return new Response(
        JSON.stringify({ error: "Both drug and herb parameters are required." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const drugClean = drug.trim();
    const herbClean = herb.trim();
    const cacheKey = buildCacheKey(drugClean, herbClean);

    // Supabase client using service role for cache read/write
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // ── Cache check ──────────────────────────────────────────────────────────
    const { data: cached } = await supabase
      .from("cached_results")
      .select("results, sources_used, fda_data, total, top_citation_count, expires_at")
      .eq("cache_key", cacheKey)
      .maybeSingle();

    if (cached && cached.expires_at && new Date(cached.expires_at) > new Date()) {
      const response: SearchResponse = {
        results: cached.results as StudyResult[],
        total: cached.total,
        sourcesUsed: cached.sources_used,
        fdaData: cached.fda_data as FdaDrugData | null,
        topCitationCount: cached.top_citation_count,
        fromCache: true,
      };
      return new Response(JSON.stringify(response), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── Live fetch ───────────────────────────────────────────────────────────
    const sourcesUsed: string[] = [];

    const [ids, fdaData] = await Promise.all([
      fetchPubMedIds(drugClean, herbClean),
      fetchFdaData(drugClean),
    ]);

    if (ids.length > 0) sourcesUsed.push("PubMed");
    if (fdaData) sourcesUsed.push("OpenFDA");

    const rawArticles = await fetchPubMedDetails(ids);

    const fdaWarnings = [
      ...(fdaData?.warnings ?? []),
      ...(fdaData?.interactions ?? []),
    ];

    // Enrich in batches of 5
    const BATCH = 5;
    const enriched: StudyResult[] = [];
    for (let i = 0; i < rawArticles.length; i += BATCH) {
      const batch = rawArticles.slice(i, i + BATCH);
      const results = await Promise.all(batch.map((a) => enrichArticle(a, drugClean, herbClean, fdaWarnings)));
      enriched.push(...results);
    }

    if (enriched.some((r) => r.doi)) sourcesUsed.push("CrossRef");
    if (enriched.some((r) => r.citationCount > 0)) sourcesUsed.push("OpenAlex");

    // Deduplicate by PMID
    const seen = new Set<string>();
    const deduped = enriched.filter((r) => {
      if (seen.has(r.pmid)) return false;
      seen.add(r.pmid);
      return true;
    });

    // Sort: composite score (study type + citations + recency + relevance)
    deduped.sort((a, b) => b.compositeScore - a.compositeScore);

    const topCitationCount = deduped.reduce((m, r) => Math.max(m, r.citationCount), 0);

    // ── Write to cache ───────────────────────────────────────────────────────
    if (deduped.length > 0) {
      const cacheRow = {
        cache_key: cacheKey,
        drug: drugClean,
        herb: herbClean,
        results: deduped,
        sources_used: sourcesUsed,
        fda_data: fdaData ?? null,
        total: deduped.length,
        top_citation_count: topCitationCount,
        cached_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      };

      // Upsert — update if stale cache exists, insert if new
      await supabase
        .from("cached_results")
        .upsert(cacheRow, { onConflict: "cache_key" });
    }

    const response: SearchResponse = {
      results: deduped,
      total: deduped.length,
      sourcesUsed,
      fdaData,
      topCitationCount,
      fromCache: false,
    };

    return new Response(JSON.stringify(response), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: "Search failed. Please try again.", detail: String(err) }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
