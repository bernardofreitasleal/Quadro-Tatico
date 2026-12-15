// TacticxLab - Worker que serve os dados do football-data.org com cache em KV.
// O site (public/index.html) continua a ser servido normalmente.
// Rotas: /api/standings/PL  /api/matches/PL  /api/scorers/PL  /api/leagues

const LEAGUES = {
  PPL: "Liga Portugal",
  PL: "Premier League",
  PD: "LaLiga",
  SA: "Serie A",
  BL1: "Bundesliga",
  FL1: "Ligue 1",
  BSA: "Brasileirão Série A",
};

// Tempo (em segundos) durante o qual os dados guardados são considerados frescos.
// Foi escolhido para ficar dentro dos limites gratuitos da Cloudflare e do football-data.org.
const TTL = { standings: 1800, matches: 1200, scorers: 7200 };

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", ...extra },
  });

async function upstream(type, code, env) {
  const base = `https://api.football-data.org/v4/competitions/${code}`;
  const url =
    type === "standings" ? `${base}/standings` :
    type === "scorers" ? `${base}/scorers?limit=20` :
    `${base}/matches?status=FINISHED,SCHEDULED,TIMED,IN_PLAY,PAUSED`;
  const r = await fetch(url, { headers: { "X-Auth-Token": env.FOOTBALL_DATA_KEY } });
  if (!r.ok) throw new Error("football-data " + r.status);
  const d = await r.json();
  if (type === "matches") {
    // Só os jogos mais relevantes: últimos 10 terminados e próximos 10.
    const all = d.matches || [];
    const done = all.filter(m => m.status === "FINISHED").slice(-10);
    const next = all.filter(m => m.status !== "FINISHED").slice(0, 10);
    return { competition: d.competition, matches: [...done, ...next] };
  }
  return d;
}

async function get(type, code, env) {
  const key = type + ":" + code;
  const cached = await env.DADOS.get(key, "json");
  const now = Date.now();
  if (cached && now - cached.t < TTL[type] * 1000) return { ...cached, stale: false };
  try {
    const d = await upstream(type, code, env);
    const rec = { t: now, d };
    await env.DADOS.put(key, JSON.stringify(rec));
    return { ...rec, stale: false };
  } catch (e) {
    if (cached) return { ...cached, stale: true }; // se a API falhar, usa os últimos dados guardados
    throw e;
  }
}

// Plantéis (com suplentes) partilhados por todos os visitantes.
// GET: qualquer pessoa lê.  PUT: só quem tiver a palavra-passe ADMIN_KEY.
async function squads(req, env) {
  const cur = (await env.DADOS.get("squads", "json")) || {};
  if (req.method === "GET") return json(cur, 200, { "cache-control": "no-cache" });
  if (req.method !== "PUT") return json({ error: "metodo invalido" }, 405);
  if (!env.ADMIN_KEY) return json({ error: "ADMIN_KEY em falta" }, 500);
  if (req.headers.get("X-Admin-Key") !== env.ADMIN_KEY) return json({ error: "nao autorizado" }, 401);
  let body;
  try { body = await req.json(); } catch (e) { return json({ error: "json invalido" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "formato invalido" }, 400);
  const out = { ...cur };
  for (const [club, v] of Object.entries(body)) {
    if (v === null) { delete out[club]; continue; }
    if (v && typeof v.f === "string" && Array.isArray(v.pl) && v.pl.length <= 60)
      out[club] = { f: v.f.slice(0, 20), pl: v.pl.map(p => ({ n: String(p.n ?? "").slice(0, 3), name: String(p.name ?? "").slice(0, 60) })) };
  }
  const txt = JSON.stringify(out);
  if (txt.length > 900000) return json({ error: "demasiado grande" }, 413);
  await env.DADOS.put("squads", txt);
  return json({ ok: true, squads: out });
}

// Caras dos jogadores (TheSportsDB). Cada equipa é pedida uma vez e fica guardada 7 dias para todos.
async function faces(u, env) {
  const club = (u.searchParams.get("club") || "").slice(0, 60);
  if (!club) return json({ error: "club em falta" }, 400);
  const key = "faces:" + club.toLowerCase();
  const c = await env.DADOS.get(key, "json");
  if (c && Date.now() - c.t < 7 * 864e5) return json(c.d, 200, { "cache-control": "public, max-age=3600" });
  try {
    const base = "https://www.thesportsdb.com/api/v1/json/3/";
    const T = await (await fetch(base + "searchteams.php?t=" + encodeURIComponent(club))).json();
    const tm = (T.teams || [])[0];
    if (!tm) throw new Error("equipa nao encontrada");
    const P = await (await fetch(base + "lookup_all_players.php?id=" + tm.idTeam)).json();
    const d = {};
    (P.player || []).forEach(p => { const img = p.strCutout || p.strRender || p.strThumb; if (img) d[p.strPlayer] = img; });
    if (Object.keys(d).length) await env.DADOS.put(key, JSON.stringify({ t: Date.now(), d }));
    return json(d, 200, { "cache-control": "public, max-age=3600" });
  } catch (e) {
    return json(c ? c.d : {}, 200, { "cache-control": "no-cache" });
  }
}

// Símbolos de todos os clubes das ligas principais, numa só resposta.
// Evita que o site faça muitos pedidos (o plano gratuito só permite 10 por minuto).
async function crests(env) {
  const key = "crests:v2";
  const c = await env.DADOS.get(key, "json");
  if (c && Date.now() - c.t < 3 * 864e5) return json(c.d, 200, { "cache-control": "public, max-age=21600" });
  const out = (c && c.d) || {};
  let ok = 0;
  for (const code of Object.keys(LEAGUES)) {
    try {
      const r = await get("standings", code, env);
      const tb = (((r.d || {}).standings || [])[0] || {}).table || [];
      const list = tb.map(x => x.team).filter(t => t && t.crest).map(t => ({ n: t.name, s: t.shortName, t: t.tla, c: t.crest }));
      if (list.length) { out[code] = list; ok++; }
    } catch (e) { /* mantém o que já estava guardado */ }
  }
  if (ok) await env.DADOS.put(key, JSON.stringify({ t: ok === Object.keys(LEAGUES).length ? Date.now() : Date.now() - 2.5 * 864e5, d: out }));
  return json(out, 200, { "cache-control": "public, max-age=3600" });
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (u.pathname === "/api/leagues") return json(LEAGUES);
    if (u.pathname === "/api/squads") return squads(req, env);
    if (u.pathname === "/api/faces") return faces(u, env);
    if (u.pathname === "/api/crests") return crests(env);
    const m = u.pathname.match(/^\/api\/(standings|matches|scorers)\/([A-Z0-9]+)$/);
    if (!m || !LEAGUES[m[2]]) return json({ error: "rota invalida" }, 404);
    if (!env.FOOTBALL_DATA_KEY) return json({ error: "chave em falta" }, 500);
    try {
      const r = await get(m[1], m[2], env);
      return json({ updated: new Date(r.t).toISOString(), stale: r.stale, data: r.d });
    } catch (e) {
      return json({ error: "sem dados de momento" }, 502);
    }
  },
};
