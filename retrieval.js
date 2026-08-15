// =====================================================================
// retrieval.js — 真实检索源客户端（零依赖，Node 原生 http/https）
// 数据源（均为公开、合法、免费的学术/开源数据 API）：
//   OpenAlex          学术作者 + 论文 + 引用/h-index（主）
//   Semantic Scholar  作者身份交叉验证
//   GitHub            用户 + 公开仓库（工程足迹）
//   DBLP              作者身份交叉验证（第二论文来源）
// =====================================================================
'use strict';

const https = require('https');
const http = require('http');

const UA = 'ai-candidate-profile/1.0 (research footprint intelligence; contact: research@example.com)';
const OPENALEX_MAILTO = process.env.OPENALEX_MAILTO || '';

// ---------- 基础请求（重定向 / 超时 / 错误） ----------
function request(url, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const timeout = opts.timeout || 12000;
    const headers = Object.assign(
      { 'User-Agent': UA, 'Accept': opts.accept || 'application/json' },
      opts.headers || {}
    );
    const req = lib.get(url, { headers }, (res) => {
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
        res.resume();
        return resolve(request(res.headers.location, opts));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode === 429) {
          const e = new Error('rate_limited');
          e.status = 429; e.retryAfter = res.headers['retry-after'] || null;
          return reject(e);
        }
        if (res.statusCode >= 400) {
          const e = new Error('HTTP ' + res.statusCode);
          e.status = res.statusCode;
          return reject(e);
        }
        resolve(data);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.setTimeout(timeout);
  });
}

async function requestJSON(url, opts) {
  const txt = await request(url, opts);
  return JSON.parse(txt);
}

// ---------- OpenAlex ----------
async function searchOpenAlexAuthor(name) {
  const q = encodeURIComponent(name);
  const mail = OPENALEX_MAILTO ? '&mailto=' + encodeURIComponent(OPENALEX_MAILTO) : '';
  const url = 'https://api.openalex.org/authors?search=' + q + '&per_page=6' + mail;
  const data = await requestJSON(url);
  return (data.results || []).map((r) => ({
    id: r.id,
    name: r.display_name,
    works_count: r.works_count,
    cited_by_count: r.cited_by_count,
    h_index: (r.summary_stats && r.summary_stats.h_index != null) ? r.summary_stats.h_index : (r.h_index || null),
    i10_index: r.summary_stats ? r.summary_stats.i10_index : null,
    orcid: r.orcid,
    institutions: (function () {
      const seen = {};
      const out = [];
      (r.last_known_institutions || []).forEach((i) => { if (!seen[i.display_name]) { seen[i.display_name] = 1; out.push(i.display_name); } });
      (r.affiliations || []).forEach((a) => { const n = a.institution && a.institution.display_name; if (n && !seen[n]) { seen[n] = 1; out.push(n); } });
      return out;
    })(),
    url: r.id
  }));
}

async function searchOpenAlexWorks(authorId) {
  const id = String(authorId).split('/').pop();
  const mail = OPENALEX_MAILTO ? '&mailto=' + encodeURIComponent(OPENALEX_MAILTO) : '';
  const url = 'https://api.openalex.org/works?filter=authorships.author.id:' + id +
              '&sort=cited_by_count:desc&per_page=10' + mail;
  const data = await requestJSON(url);
  return (data.results || []).map((w) => {
    const src = w.primary_location && w.primary_location.source;
    return {
      title: w.title,
      year: w.publication_year,
      citations: w.cited_by_count,
      venue: src ? src.display_name : null,
      type: w.type,
      url: w.doi ? 'https://doi.org/' + w.doi : w.id
    };
  });
}

// ---------- Semantic Scholar ----------
async function searchSemanticScholar(name) {
  const q = encodeURIComponent(name);
  const url = 'https://api.semanticscholar.org/graph/v1/author/search?query=' + q +
              '&limit=3&fields=name,affiliations,hIndex,paperCount,citationCount';
  let data;
  try {
    data = await requestJSON(url);
  } catch (e) {
    if (e.status === 429) { await sleep(2500); data = await requestJSON(url); }
    else throw e;
  }
  return (data.data || []).map((a) => ({
    id: a.authorId,
    name: a.name,
    h_index: a.hIndex != null ? a.hIndex : null,
    paper_count: a.paperCount != null ? a.paperCount : null,
    citation_count: a.citationCount != null ? a.citationCount : null,
    affiliations: (a.affiliations || []).map((x) => x || '').filter(Boolean),
    url: 'https://www.semanticscholar.org/author/' + a.authorId
  }));
}

// ---------- GitHub ----------
async function searchGitHub(name) {
  const accept = 'application/vnd.github+json';
  const q = encodeURIComponent(name);
  const data = await requestJSON('https://api.github.com/search/users?q=' + q + '&per_page=3', { accept });
  const items = data.items || [];
  if (!items.length) return null;

  // 逐个核对 profile 真实姓名，尽量匹配；否则标注低置信度
  const nl = name.toLowerCase();
  let chosen = null, confidence = 'Low';
  for (const it of items) {
    let d;
    try { d = await requestJSON('https://api.github.com/users/' + encodeURIComponent(it.login), { accept }); }
    catch (e) { continue; }
    if (!chosen) chosen = d;
    const pn = (d.name || '').toLowerCase();
    if (pn && pn.indexOf(nl) >= 0) { chosen = d; confidence = 'Medium'; break; }
  }
  if (!chosen) return null;

  let repos = [];
  try {
    const rdata = await requestJSON('https://api.github.com/users/' + encodeURIComponent(chosen.login) + '/repos?sort=stars&per_page=6', { accept });
    repos = (Array.isArray(rdata) ? rdata : []).map((rp) => ({
      name: rp.full_name || rp.name,
      stars: rp.stargazers_count,
      language: rp.language,
      description: rp.description,
      url: rp.html_url
    }));
  } catch (e) { repos = []; }

  return {
    login: chosen.login,
    name: chosen.name,
    bio: chosen.bio,
    followers: chosen.followers,
    public_repos: chosen.public_repos,
    html_url: chosen.html_url,
    repos: repos,
    identity_confidence: confidence,
    note: 'GitHub 用户名与真实姓名自动对应不可靠（confidence=' + confidence + '），需人工确认'
  };
}

// ---------- DBLP ----------
async function searchDBLP(name) {
  const q = encodeURIComponent(name);
  const url = 'https://dblp.org/search/author/api?q=' + q + '&format=json&h=3';
  const data = await requestJSON(url);
  const hit = data && data.result && data.result.hits && data.result.hits.hit;
  if (!hit) return [];
  const arr = Array.isArray(hit) ? hit : [hit];
  return arr.map((h) => ({
    name: h.info && h.info.author,
    url: h.info && h.info.url
  })).filter((x) => x.name);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = {
  request, requestJSON,
  searchOpenAlexAuthor, searchOpenAlexWorks,
  searchSemanticScholar, searchGitHub, searchDBLP
};
