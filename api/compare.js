
// api/compare.js
// UPC Comparison Check — Vercel serverless function
//
// Required Vercel environment variable:
// TAVILY_API_KEY
//
// Expected request body:
// { amazon, secondary, secondaryType: "url" | "code" }

const MAX_TEXT = 180000;
const TIMEOUT_MS = 12000;

module.exports = async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      verdict: "Method not allowed",
      kind: "warning",
      message: "Use POST to submit a comparison."
    });
  }

  try {
    const body = req.body || {};
    const amazonInput = String(body.amazon || "").trim();
    const secondaryInput = String(body.secondary || "").trim();
    const secondaryType = String(body.secondaryType || "url").toLowerCase();

    if (!amazonInput || !secondaryInput) {
      return res.status(400).json({
        verdict: "Missing input",
        kind: "warning",
        message: "Enter an Amazon ASIN or URL and a marketplace URL or barcode."
      });
    }

    const asin = getAsin(amazonInput);
    if (!asin) {
      return res.status(400).json({
        verdict: "Invalid Amazon input",
        kind: "warning",
        message: "Enter a valid Amazon ASIN or Amazon product URL."
      });
    }

    const amazonUrl = /^https?:\/\//i.test(amazonInput)
      ? amazonInput
      : `https://www.amazon.com/dp/${asin}`;

    const amazonPage = await readProductPage(amazonUrl);
    const amazonData = amazonPage.data;

    let marketplaceData;

    if (secondaryType === "code") {
      const codes = extractBarcodes(secondaryInput);
      marketplaceData = {
        title: "Marketplace barcode input",
        brand: "",
        model: "",
        upcs: codes,
        images: [],
        url: "",
        accessible: true,
        text: secondaryInput
      };
    } else {
      const secondaryUrl = normalizeUrl(secondaryInput);

      if (!secondaryUrl) {
        return res.status(400).json({
          verdict: "Invalid marketplace URL",
          kind: "warning",
          message: "Enter a valid marketplace product URL."
        });
      }

      const marketplacePage = await readProductPage(secondaryUrl);
      marketplaceData = marketplacePage.data;
    }

    // A barcode entered directly is authoritative user-provided input.
    // Search is used to supplement information from product URLs.
    const tavilyKey = process.env.TAVILY_API_KEY || "";
    let research = {
      attempted: false,
      successful: false,
      results: [],
      errors: []
    };

    if (tavilyKey) {
      research = await researchProducts({
        key: tavilyKey,
        asin,
        amazonData,
        marketplaceData,
        amazonUrl,
        marketplaceUrl: marketplaceData.url
      });

      if (research.amazonCodes.length) {
        amazonData.upcs = unique([
          ...amazonData.upcs,
          ...research.amazonCodes
        ]);
      }

      if (secondaryType !== "code" && research.marketplaceCodes.length) {
        marketplaceData.upcs = unique([
          ...marketplaceData.upcs,
          ...research.marketplaceCodes
        ]);
      }

      if (!amazonData.title && research.amazonTitle) {
        amazonData.title = research.amazonTitle;
      }

      if (!marketplaceData.title && research.marketplaceTitle) {
        marketplaceData.title = research.marketplaceTitle;
      }

      amazonData.upcs = unique(amazonData.upcs);
      marketplaceData.upcs = unique(marketplaceData.upcs);
    }

    const amazonCodes = amazonData.upcs || [];
    const marketplaceCodes = marketplaceData.upcs || [];

    // UPC-A and EAN-13 may represent the same GTIN when the EAN
    // is simply the UPC with a leading zero.
    const matchingCodes = findMatchingCodes(amazonCodes, marketplaceCodes);

    if (matchingCodes.length) {
      return res.status(200).json({
        verdict: "UPC MATCH",
        kind: "success",
        message: "UPC MATCH",
        amazon: { upcs: amazonCodes },
        marketplace: { upcs: marketplaceCodes },
        details: [],
        note: ""
      });
    }

    // Do not claim a barcode is missing if research was blocked or failed.
    const amazonSearchUnavailable =
      !amazonData.accessible && !research.successful;
    const marketplaceSearchUnavailable =
      secondaryType !== "code" &&
      !marketplaceData.accessible &&
      !research.successful;

    if (!amazonCodes.length && amazonSearchUnavailable) {
      return inconclusiveResult(
        "Amazon product data could not be accessed or verified. No UPC conclusion can be made."
      );
    }

    if (!marketplaceCodes.length && marketplaceSearchUnavailable) {
      return inconclusiveResult(
        "Marketplace product data could not be accessed or verified. No UPC conclusion can be made."
      );
    }

    if (!amazonCodes.length && !marketplaceCodes.length) {
      if (!research.successful && secondaryType !== "code") {
        return inconclusiveResult(
          "No verifiable UPCs were found, but the product pages and external research could not be checked reliably."
        );
      }

      return res.status(200).json({
        verdict: "Both sites have no UPC",
        kind: "warning",
        message: "Both sites have no UPC",
        amazon: { upcs: [] },
        marketplace: { upcs: [] },
        details: [],
        note: "No valid UPC, EAN, or GTIN was found in the accessible product information or search results."
      });
    }

    if (!amazonCodes.length) {
      return res.status(200).json({
        verdict: "No UPC found in Amazon",
        kind: "warning",
        message: "No UPC found in Amazon",
        amazon: { upcs: [] },
        marketplace: { upcs: marketplaceCodes },
        details: [],
        note: "A valid Amazon UPC, EAN, or GTIN could not be verified."
      });
    }

    if (!marketplaceCodes.length) {
      return res.status(200).json({
        verdict: "No UPC found in Marketplace",
        kind: "warning",
        message: "No UPC found in Marketplace",
        amazon: { upcs: amazonCodes },
        marketplace: { upcs: [] },
        details: [],
        note: "A valid marketplace UPC, EAN, or GTIN could not be verified."
      });
    }

    // Both sides have barcodes but none match: select one from each
    // side for the detailed product identity comparison.
    const selectedAmazonCode = randomItem(amazonCodes);
    const selectedMarketplaceCode = randomItem(marketplaceCodes);

    const comparison = compareProductDetails(
      amazonData,
      marketplaceData
    );

    const sources = unique([
      amazonUrl,
      marketplaceData.url,
      ...research.results.map(item => item.url)
    ].filter(Boolean));

    const details = [
      `Selected Amazon barcode for review: ${selectedAmazonCode}`,
      `Selected marketplace barcode for review: ${selectedMarketplaceCode}`,
      `Amazon product: ${amazonData.title || "Title not verified"}`,
      `Marketplace product: ${marketplaceData.title || "Title not verified"}`,
      `Brand comparison: ${comparison.brand}`,
      `Model comparison: ${comparison.model}`,
      `Product title comparison: ${comparison.title}`,
      `Product identity assessment: ${comparison.assessment}`,
      `Other Amazon barcodes for offline review: ${remaining(amazonCodes, selectedAmazonCode)}`,
      `Other marketplace barcodes for offline review: ${remaining(marketplaceCodes, selectedMarketplaceCode)}`
    ];

    if (sources.length) {
      details.push("Research sources: " + sources.join(" | "));
    }

    if (!research.successful && tavilyKey) {
      details.push("External search did not return usable results; this assessment relies on accessible page data.");
    }

    const verdict = comparison.verdict;

    return res.status(200).json({
      verdict,
      kind: verdict === "POTENTIAL MATCH" ? "success" : "warning",
      message: verdict,
      amazon: {
        upcs: amazonCodes,
        selectedUpc: selectedAmazonCode,
        title: amazonData.title || "",
        brand: amazonData.brand || "",
        model: amazonData.model || "",
        images: amazonData.images || [],
        url: amazonUrl
      },
      marketplace: {
        upcs: marketplaceCodes,
        selectedUpc: selectedMarketplaceCode,
        title: marketplaceData.title || "",
        brand: marketplaceData.brand || "",
        model: marketplaceData.model || "",
        images: marketplaceData.images || [],
        url: marketplaceData.url || ""
      },
      details,
      note:
        "Different UPCs alone do not prove that two products are different. This is an automated preliminary assessment; verify conflicting barcode records with the manufacturer."
    });

  } catch (error) {
    console.error("UPC comparison error:", error);

    return res.status(500).json({
      verdict: "Backend error",
      kind: "warning",
      message: "The comparison could not be completed.",
      note: error.message || "Unexpected server error."
    });
  }
};

// ---------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function normalizeUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (isBlockedHost(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function isBlockedHost(host) {
  const h = String(host || "").toLowerCase();

  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h === "0.0.0.0"
  ) return true;

  // Block common private and link-local IPv4 ranges.
  const match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);

    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) return true;
  }

  return false;
}

function getAsin(value) {
  const text = String(value || "").trim();

  if (/^[A-Z0-9]{10}$/i.test(text)) {
    return text.toUpperCase();
  }

  try {
    const url = new URL(text);
    if (!/(^|\.)amazon\./i.test(url.hostname)) return null;

    const match = url.pathname.match(
      /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i
    );

    return match ? match[1].toUpperCase() : null;
  } catch {
    return null;
  }
}

async function fetchText(url, timeout = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36",
        "Accept":
          "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const finalUrl = new URL(response.url);
    if (isBlockedHost(finalUrl.hostname)) {
      throw new Error("Redirected to a blocked host.");
    }

    const text = await response.text();

    return {
      text: text.slice(0, MAX_TEXT),
      finalUrl: response.url,
      status: response.status
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------
// Product page extraction
// ---------------------------------------------------------

async function readProductPage(url) {
  const empty = {
    title: "",
    brand: "",
    model: "",
    upcs: [],
    images: [],
    url,
    accessible: false,
    text: ""
  };

  try {
    const page = await fetchText(url);
    const data = extractPageData(page.text, page.finalUrl);

    return {
      ok: true,
      data: {
        ...data,
        url: page.finalUrl,
        accessible: true,
        text: page.text
      }
    };
  } catch (error) {
    return {
      ok: false,
      error: error.message,
      data: empty
    };
  }
}

function extractPageData(html, url) {
  const result = {
    title: "",
    brand: "",
    model: "",
    upcs: [],
    images: [],
    url,
    accessible: true,
    text: ""
  };

  const plain = decodeHtml(
    html
      .replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, " $1 ")
      .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  );

  result.text = plain.slice(0, 50000);

  const titleMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  if (titleMatch) result.title = cleanText(titleMatch[1]);

  const imageMatch = html.match(
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i
  );

  if (imageMatch) result.images.push(decodeHtml(imageMatch[1]));

  // Read JSON-LD and recursively inspect product data.
  const scripts = html.match(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi
  ) || [];

  for (const script of scripts) {
    const jsonText = script
      .replace(/^.*?>/s, "")
      .replace(/<\/script>.*$/is, "")
      .trim();

    try {
      const json = JSON.parse(jsonText);
      walkProductJson(json, result);
    } catch {
      // Some retailers return malformed or partial JSON-LD.
    }
  }

  // Search common embedded product-state fields, including Target's
  // primary_barcode / primaryBarcode property.
  const embedded = html.match(
    /["'](?:gtin8|gtin12|gtin13|gtin14|upc|ean|barcode|primary_barcode|primaryBarcode|product_barcode|productBarcode)["']\s*:\s*["']?([0-9]{8,14})/gi
  ) || [];

  for (const match of embedded) {
    const number = match.match(/([0-9]{8,14})/);
    if (number) addBarcode(result.upcs, number[1]);
  }

  // Labeled visible text such as "UPC: 012345678905".
  const labeled = extractLabeledBarcodes(plain);
  result.upcs = unique([...result.upcs, ...labeled]);

  result.title = cleanText(result.title);
  result.brand = cleanText(result.brand);
  result.model = cleanText(result.model);
  result.upcs = unique(result.upcs);
  result.images = unique(result.images);

  return result;
}

function walkProductJson(obj, result) {
  if (!obj || typeof obj !== "object") return;

  if (Array.isArray(obj)) {
    for (const item of obj) walkProductJson(item, result);
    return;
  }

  for (const [key, value] of Object.entries(obj)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");

    if (
      [
        "gtin8",
        "gtin12",
        "gtin13",
        "gtin14",
        "upc",
        "ean",
        "barcode",
        "primarybarcode",
        "productbarcode"
      ].includes(normalizedKey)
    ) {
      if (typeof value === "string" || typeof value === "number") {
        addBarcode(result.upcs, String(value));
      }
    }

    if (normalizedKey === "name" && !result.title && typeof value === "string") {
      result.title = value;
    }

    if (normalizedKey === "brand") {
      if (typeof value === "string" && !result.brand) {
        result.brand = value;
      } else if (value && typeof value.name === "string" && !result.brand) {
        result.brand = value.name;
      }
    }

    if (
      ["model", "mpn", "manufacturerpartnumber", "sku"].includes(normalizedKey) &&
      !result.model &&
      (typeof value === "string" || typeof value === "number")
    ) {
      result.model = String(value);
    }

    if (normalizedKey === "image") {
      if (typeof value === "string") result.images.push(value);
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") result.images.push(item);
          else if (item && item.url) result.images.push(item.url);
        }
      }
      if (value && typeof value === "object" && value.url) {
        result.images.push(value.url);
      }
    }

    if (value && typeof value === "object") {
      walkProductJson(value, result);
    }
  }
}

function extractLabeledBarcodes(text) {
  const found = [];
  const patterns = [
    /\b(?:UPC|EAN|GTIN(?:-?\d{2})?|primary[_ ]?barcode|product[_ ]?barcode)\b\s*[:#=\-]?\s*([0-9][0-9\s-]{6,18}[0-9])/gi
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      addBarcode(found, match[1]);
    }
  }

  return unique(found);
}

// ---------------------------------------------------------
// Barcode validation and matching
// ---------------------------------------------------------

function addBarcode(list, raw) {
  const digits = String(raw || "").replace(/\D/g, "");

  if (![8, 12, 13, 14].includes(digits.length)) return;
  if (!validCheckDigit(digits)) return;

  list.push(digits);
}

function extractBarcodes(value) {
  const found = [];
  const matches = String(value || "").match(/\d{8,14}/g) || [];

  for (const match of matches) {
    addBarcode(found, match);
  }

  return unique(found);
}

function validCheckDigit(code) {
  const digits = String(code).split("").map(Number);
  const check = digits.pop();

  let sum = 0;
  let weight = 3;

  for (let i = digits.length - 1; i >= 0; i--) {
    sum += digits[i] * weight;
    weight = weight === 3 ? 1 : 3;
  }

  return (10 - (sum % 10)) % 10 === check;
}

function canonicalBarcode(code) {
  const digits = String(code);

  // A UPC-A and an EAN-13 with a leading zero represent the same GTIN.
  if (digits.length === 12) return "0" + digits;
  if (digits.length === 13 && digits.startsWith("0")) return digits;

  return digits;
}

function findMatchingCodes(a, b) {
  const right = new Set(b.map(canonicalBarcode));
  return a.filter(code => right.has(canonicalBarcode(code)));
}

// ---------------------------------------------------------
// Tavily web research
// ---------------------------------------------------------

async function tavilySearch(key, query) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: key,
        query,
        search_depth: "advanced",
        max_results: 6,
        include_answer: true,
        include_raw_content: true
      })
    });

    if (!response.ok) {
      throw new Error(`Tavily returned HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function researchProducts({
  key,
  asin,
  amazonData,
  marketplaceData,
  amazonUrl,
  marketplaceUrl
}) {
  const state = {
    attempted: true,
    successful: false,
    results: [],
    errors: [],
    amazonCodes: [],
    marketplaceCodes: [],
    amazonTitle: "",
    marketplaceTitle: ""
  };

  const queries = [
    {
      side: "amazon",
      query: `"${asin}" Amazon product UPC EAN GTIN barcode`
    }
  ];

  if (amazonData.title) {
    queries.push({
      side: "amazon",
      query: `"${amazonData.title}" UPC EAN GTIN manufacturer model`
    });
  }

  if (marketplaceUrl) {
    queries.push({
      side: "marketplace",
      query: `"${marketplaceUrl}" UPC EAN GTIN primary_barcode`
    });
  }

  if (marketplaceData.title) {
    queries.push({
      side: "marketplace",
      query: `"${marketplaceData.title}" UPC EAN GTIN barcode manufacturer`
    });
  }

  const tasks = queries.map(async item => {
    try {
      const data = await tavilySearch(key, item.query);
      state.successful = true;

      const results = Array.isArray(data.results) ? data.results : [];

      for (const result of results) {
        const content = [
          result.title || "",
          result.content || "",
          result.raw_content || ""
        ].join("\n");

        state.results.push({
          title: result.title || "",
          url: result.url || "",
          content: String(result.content || "").slice(0, 1800)
        });

        const codes = extractSearchBarcodes(content);

        if (item.side === "amazon") {
          state.amazonCodes.push(...codes);
        } else {
          state.marketplaceCodes.push(...codes);
        }

        if (item.side === "amazon" && !state.amazonTitle && result.title) {
          state.amazonTitle = result.title;
        }

        if (
          item.side === "marketplace" &&
          !state.marketplaceTitle &&
          result.title
        ) {
          state.marketplaceTitle = result.title;
        }
      }

      if (data.answer) {
        const answerCodes = extractSearchBarcodes(data.answer);
        if (item.side === "amazon") state.amazonCodes.push(...answerCodes);
        else state.marketplaceCodes.push(...answerCodes);
      }
    } catch (error) {
      state.errors.push(error.message);
    }
  });

  await Promise.all(tasks);

  state.amazonCodes = unique(state.amazonCodes);
  state.marketplaceCodes = unique(state.marketplaceCodes);
  state.results = uniqueByUrl(state.results);

  return state;
}

function extractSearchBarcodes(text) {
  const found = [];
  const source = String(text || "");

  // Explicit barcode labels.
  const labeled = extractLabeledBarcodes(source);
  found.push(...labeled);

  // Structured data keys, including primary_barcode.
  const structured =
    /["'](?:gtin8|gtin12|gtin13|gtin14|upc|ean|barcode|primary_barcode|primarybarcode|product_barcode|productbarcode)["']\s*:\s*["']?([0-9]{8,14})/gi;

  let match;
  while ((match = structured.exec(source)) !== null) {
    addBarcode(found, match[1]);
  }

  return unique(found);
}

function uniqueByUrl(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = item.url || item.title;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------
// Product comparison
// ---------------------------------------------------------

function compareProductDetails(amazon, marketplace) {
  const aTitle = cleanText(amazon.title || "");
  const mTitle = cleanText(marketplace.title || "");
  const aBrand = cleanText(amazon.brand || "");
  const mBrand = cleanText(marketplace.brand || "");
  const aModel = cleanText(amazon.model || "");
  const mModel = cleanText(marketplace.model || "");

  const brand = compareField(aBrand, mBrand);
  const model = compareField(aModel, mModel);
  const titleScore = similarity(aTitle, mTitle);

  let verdict = "INCONCLUSIVE";
  let assessment = "There is not enough verified product information to decide.";

  if (brand === "conflict" || model === "conflict") {
    verdict = "NOT A MATCH";
    assessment = "The available brand or model identifiers conflict.";
  } else if (
    titleScore >= 0.62 &&
    brand !== "conflict" &&
    model !== "conflict"
  ) {
    verdict = "POTENTIAL MATCH";
    assessment = "The product titles are similar and no clear brand or model conflict was detected.";
  } else if (titleScore < 0.25 && aTitle && mTitle) {
    verdict = "NOT A MATCH";
    assessment = "The product titles have very little similarity.";
  }

  return {
    verdict,
    brand: brand === "unknown" ? "Not verified" : brand,
    model: model === "unknown" ? "Not verified" : model,
    title: aTitle && mTitle
      ? `Similarity score: ${Math.round(titleScore * 100)}%`
      : "Insufficient title data",
    assessment
  };
}

function compareField(a, b) {
  if (!a || !b) return "unknown";

  const x = normalizeWords(a);
  const y = normalizeWords(b);

  if (x === y || x.includes(y) || y.includes(x)) return "consistent";
  return "conflict";
}

function similarity(a, b) {
  if (!a || !b) return 0;

  const x = new Set(normalizeWords(a).split(" ").filter(Boolean));
  const y = new Set(normalizeWords(b).split(" ").filter(Boolean));

  if (!x.size || !y.size) return 0;

  const intersection = [...x].filter(word => y.has(word)).length;
  return intersection / new Set([...x, ...y]).size;
}

function normalizeWords(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------
// General helpers
// ---------------------------------------------------------

function cleanText(value) {
  return decodeHtml(String(value || ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCharCode(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCharCode(parseInt(n, 16))
    );
}

function unique(values) {
  return [...new Set(
    (values || []).filter(Boolean).map(value => String(value))
  )];
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function remaining(items, selected) {
  const others = items.filter(code => code !== selected);
  return others.length ? others.join(", ") : "None";
}

function inconclusiveResult(message) {
  return {
    verdict: "INCONCLUSIVE",
    kind: "warning",
    message,
    amazon: { upcs: [] },
    marketplace: { upcs: [] },
    details: [],
    note: "A blocked page or unavailable search result is not proof that a product has no UPC."
  };
}
