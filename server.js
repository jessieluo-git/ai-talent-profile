// =====================================================================
// AI 研究员数字足迹情报系统 — 后端服务（零依赖 Node.js）
// 功能：
//   1. 静态托管前端 index.html
//   2. REST API：
//      GET  /api/health    -> 健康检查
//      GET  /api/samples   -> 返回示例候选人报告（演示用）
//      POST /api/analyze   -> 真实检索候选人数字足迹并返回结构化报告
//
// 真实检索：通过 retrieval.js 调用 OpenAlex / Semantic Scholar / GitHub / DBLP
// 完成「足迹发现 + 身份解析 + 交叉验证 + 量化指标」。
// 深度分析（思维模式 / 轨迹 / 安全观 / 工作方式）仍需 AI 执行，报告中会明确标注。
//
// 启动：node server.js   （默认端口 8787，可用环境变量 PORT 覆盖）
// =====================================================================
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  searchOpenAlexAuthor, searchOpenAlexWorks,
  searchSemanticScholar, searchGitHub, searchDBLP
} = require('./retrieval');

const PORT = process.env.PORT || 8787;
const ROOT = __dirname;

// ---------- 示例数据（演示用，虚构人物） ----------
const SAMPLES = [
  { demo: true, candidate: { name: '沈砚 (Shen Yan)', institution: '澜舟大学 · 认知智能实验室', role: 'PhD Candidate（第四年）', area: '多模态大模型对齐与评估' }, meta: { date: '2026-08-15', overall: 81, confidence: 'High' }, verdict: 'Strong Candidate' },
  { demo: true, candidate: { name: '赵启 (Zhao Qi)', institution: '（未确认）', role: '（未确认）', area: '（未确认）' }, meta: { date: '2026-08-15', overall: null, confidence: 'Unverified' }, verdict: 'Insufficient Evidence' }
];

// ---------- 身份解析：从多源结果中选出最可能的作者 ----------
function resolveIdentity(oaAuthors, institution) {
  if (!oaAuthors.length) return { resolved: false, confidence: 'Unverified', match: null };
  let match = oaAuthors[0];
  let confidence = 'Medium';
  if (institution && institution.trim()) {
    const kw = institution.trim().toLowerCase();
    const found = oaAuthors.find((a) => (a.institutions || []).some((i) => i.toLowerCase().indexOf(kw) >= 0));
    if (found) { match = found; confidence = 'High'; }
    else { confidence = 'Low'; } // 提供了机构但不匹配 → 可能同名误匹配
  }
  return { resolved: true, confidence: confidence, match: match };
}

function reasonOf(err) {
  if (!err) return 'unknown';
  if (err.status === 429) return '限流（rate limited）';
  if (err.status === 408) return '超时';
  if (err.status) return 'HTTP ' + err.status;
  return err.message || String(err);
}

// ---------- 真实检索编排 ----------
async function analyze(payload) {
  const name = (payload && payload.name ? String(payload.name).trim() : '') || '';
  const institution = (payload && payload.institution) || '';
  const depth = (payload && payload.depth) || 3;
  const position = (payload && payload.position) || '';

  if (!name) {
    return {
      meta: { date: today(), depth: depth, overall: null, confidence: 'Unverified' },
      candidate: { name: '（未提供）', institution: institution || '（未提供）' },
      identity: { resolved: false, confidence: 'Unverified', match: null },
      papers: [], github: null, cross_validation: {}, quant: null, errors: [], caveats: [],
      deep_analysis_request: '',
      note: '缺少候选人姓名，无法开始检索。'
    };
  }

  // 并行检索四个源
  const [oa, ss, gh, dblp] = await Promise.allSettled([
    searchOpenAlexAuthor(name),
    searchSemanticScholar(name),
    searchGitHub(name),
    searchDBLP(name)
  ]);

  const errors = [];
  function ok(r, src) { if (r.status === 'fulfilled') return r.value; errors.push({ source: src, error: reasonOf(r.reason) }); return null; }

  const oaAuthors = ok(oa, 'OpenAlex') || [];
  const ssAuthors = ok(ss, 'Semantic Scholar') || [];
  const github = ok(gh, 'GitHub');
  const dblpAuthors = ok(dblp, 'DBLP') || [];

  // 身份解析
  const identity = resolveIdentity(oaAuthors, institution);

  // 拉取主作者的论文（按引用排序）
  let papers = [];
  if (identity.match && identity.match.id) {
    try { papers = await searchOpenAlexWorks(identity.match.id); }
    catch (e) { errors.push({ source: 'OpenAlex(works)', error: reasonOf(e) }); }
  }

  const quant = identity.match
    ? { works_count: identity.match.works_count, cited_by: identity.match.cited_by_count, h_index: identity.match.h_index, i10_index: identity.match.i10_index }
    : null;

  const caveats = [];
  if (/[\u4e00-\u9fff]/.test(name)) caveats.push('检测到中文姓名：学术数据库（OpenAlex / Semantic Scholar / DBLP）主要收录英文/拼音名，建议改用英文名检索（如「Kaiming He」）。');
  if (identity.resolved) caveats.push('OpenAlex 作者消歧可能不完美：可能将同一人拆分为多个实体、或合并同名不同人，导致 works_count / 引用数 / 机构列表存在噪声，建议以作者页为准。');

  return {
    meta: { date: today(), depth: depth, overall: null, confidence: identity.confidence },
    candidate: { name: name, institution: institution || '（未提供）' },
    identity: {
      resolved: identity.resolved,
      confidence: identity.confidence,
      match: identity.match
    },
    papers: papers,
    github: github,
    cross_validation: {
      semantic_scholar: ssAuthors.map((a) => ({ name: a.name, h_index: a.h_index, paper_count: a.paper_count, citation_count: a.citation_count, affiliations: a.affiliations, url: a.url })),
      dblp: dblpAuthors.map((a) => ({ name: a.name, url: a.url }))
    },
    quant: quant,
    errors: errors,
    caveats: caveats,
    deep_analysis_request: buildDeepRequest(name, institution, position, identity, quant, papers, github),
    note: '自动检索已完成「足迹发现 + 身份解析 + 交叉验证 + 量化指标」。研究深度 / 原创性 / 技术思维 / 轨迹 / 安全观 / 工作方式等需 AI 深度分析。'
  };
}

// ---------- 生成「交接给 WorkBuddy 的深度分析请求」 ----------
function buildDeepRequest(name, institution, position, identity, quant, papers, github) {
  const L = [];
  L.push('【AI 研究员深度分析请求】');
  L.push('');
  L.push('请对以下候选人进行全数字足迹深度分析，产出 18 段式人才画像报告。');
  L.push('');
  L.push('候选人：' + name);
  if (institution) L.push('机构：' + institution);
  if (position) L.push('目标岗位：' + position);
  L.push('');
  L.push('【自动检索已获取的足迹（供参考，可进一步联网验证）】');
  if (identity && identity.match) {
    L.push('- 身份解析：' + identity.match.name + '（置信度 ' + identity.confidence + '）');
    if (quant) L.push('- 量化指标：h-index ' + (quant.h_index != null ? quant.h_index : '—') + '，被引 ' + (quant.cited_by || 0) + '，论文 ' + (quant.works_count || 0) + ' 篇');
  } else {
    L.push('- 身份解析：未解析（置信度 ' + (identity.confidence || 'Unverified') + '）');
  }
  if (papers && papers.length) {
    L.push('- 代表论文：');
    papers.slice(0, 5).forEach((p) => { L.push('  · ' + p.title + '（' + (p.year || '—') + '，被引 ' + (p.citations || 0) + '）'); });
  }
  if (github) {
    L.push('- GitHub：' + github.login + '（' + github.public_repos + ' 个公开仓库，身份置信度 ' + github.identity_confidence + '）');
    if (github.repos && github.repos.length) github.repos.slice(0, 3).forEach((r) => { L.push('  · ' + r.name + '（' + (r.stars || 0) + ' star）'); });
  }
  L.push('');
  L.push('请用联网检索 + 深度分析补齐以下自动检索无法完成的维度：');
  L.push('1. 研究深度 / 原创性 / 技术难度 / 影响力 / 独立性');
  L.push('2. 技术思维模式（问题定义、一原理思维、系统观、经验验证、权衡取舍、质疑精神、抽象能力、独立思考）');
  L.push('3. 研究轨迹演化（早期→转折→突破→当前焦点→新兴方向）');
  L.push('4. AI 安全 / 安全工程观');
  L.push('5. 工作方式信号（研究自主性、协作、工程 ownership、开源倾向、文档、沟通、学术/产品取向）');
  L.push('6. 矛盾检测、核心优势、不足/未知、证据链、针对性面试问题');
  L.push('7. 最终判定（Exceptional / Strong Candidate / Promising / Specialist / Watchlist / Insufficient Evidence）');
  L.push('');
  L.push('要求：只基于公开可验证信息；严格区分事实/观察/推断；禁止推断敏感属性与人格；每个结论附证据与置信度；重大结论至少两个独立来源。');
  return L.join('\n');
}

function today() { return new Date().toISOString().slice(0, 10); }

// ---------- HTTP 辅助 ----------
function sendJSON(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(obj, null, 2));
}
function sendText(res, code, text, type) {
  res.writeHead(code, { 'Content-Type': (type || 'text/plain') + '; charset=utf-8' });
  res.end(text);
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

// ---------- 路由 ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  if (pathname === '/api/health') {
    return sendJSON(res, 200, { status: 'ok', service: 'ai-candidate-profile', time: new Date().toISOString() });
  }

  if (pathname === '/api/samples') {
    return sendJSON(res, 200, { count: SAMPLES.length, samples: SAMPLES });
  }

  if (pathname === '/api/analyze' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let payload = {};
      try { payload = raw ? JSON.parse(raw) : {}; } catch (e) { return sendJSON(res, 400, { error: 'JSON 解析失败' }); }
      try {
        const result = await analyze(payload);
        sendJSON(res, 200, result);
      } catch (e) {
        sendJSON(res, 500, { error: '检索编排失败：' + (e.message || e) });
      }
    });
    return;
  }

  // 静态文件（仅允许本目录，防目录穿越）
  let filePath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const abs = path.join(ROOT, safePath);
  if (abs.indexOf(ROOT) !== 0) return sendText(res, 403, 'Forbidden');

  fs.readFile(abs, (err, data) => {
    if (err) return sendText(res, 404, '404 Not Found: ' + pathname);
    const ext = path.extname(abs).toLowerCase();
    // index.html 注入雷达系统地址（云端通过环境变量 RADAR_URL 配置）
    if (safePath === '/index.html') {
      data = String(data).replace(/__RADAR_URL__/g, process.env.RADAR_URL || '');
    }
    sendText(res, 200, data, MIME[ext] || 'application/octet-stream');
  });
});

server.listen(PORT, () => {
  console.log('AI 研究员数字足迹情报系统 已启动（含真实检索）');
  console.log('  本机访问:  http://localhost:' + PORT);
  console.log('  健康检查:  http://localhost:' + PORT + '/api/health');
  console.log('  真实检索:  POST http://localhost:' + PORT + '/api/analyze');
});
