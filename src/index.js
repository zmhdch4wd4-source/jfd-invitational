// JFD 70's Invitational — serveur
// Trois rôles : administrateur (code), marqueur (jeton de partie), lecteur (rien).
import { ROUNDS, PLAYERS } from "./courses.js";

const JSONH = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: JSONH });
const bad = (m, s = 400) => json({ error: m }, s);

/* ------------------------------------------------------------------ base */
let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS scores (
        round TEXT NOT NULL, player TEXT NOT NULL, hole INTEGER NOT NULL,
        strokes INTEGER NOT NULL, PRIMARY KEY (round, player, hole))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS announces (
        round TEXT NOT NULL, player TEXT NOT NULL, value INTEGER NOT NULL,
        PRIMARY KEY (round, player))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
        round TEXT NOT NULL, kind TEXT NOT NULL, txt TEXT NOT NULL)`),
  ]);
  ready = true;
}
async function getSetting(db, key, fallback) {
  const r = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first();
  if (!r) return fallback;
  try { return JSON.parse(r.value); } catch { return fallback; }
}
const setSetting = (db, key, value) =>
  db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2)
              ON CONFLICT(key) DO UPDATE SET value = ?2`).bind(key, JSON.stringify(value)).run();

/* ------------------------------------------------------------ sécurité */
async function sha(text) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function token(n = 12) {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => a[x % a.length]).join("");
}
/**
 * Résout le rôle du porteur :
 *   "admin"                                   — le code d'administration
 *   {kind:"marker", id, grants:[{round,flight}]} — désigné marqueur, ou porteur d'un jeton
 *   {kind:"player", id}                       — identifié, mais ne marque rien aujourd'hui
 *   null                                      — anonyme
 */
async function auth(req, db) {
  const h = req.headers.get("x-jfd-auth") || "";
  if (h.startsWith("admin:")) {
    const stored = await getSetting(db, "adminHash", null);
    if (stored && (await sha(h.slice(6))) === stored) return "admin";
    return null;
  }
  const flights = await getSetting(db, "flights", {});
  const grantsFor = (test) => {
    const g = [];
    for (const [round, list] of Object.entries(flights))
      for (const f of list) if (test(f)) g.push({ round, flight: f });
    return g;
  };
  if (h.startsWith("token:")) {
    const t = h.slice(6);
    const g = grantsFor((f) => f.token === t);
    return g.length ? { kind: "marker", id: g[0].flight.marker, grants: g } : null;
  }
  if (h.startsWith("player:")) {
    const id = h.slice(7);
    const players = await getSetting(db, "players", PLAYERS);
    if (!players.some((p) => p.id === id)) return null;
    const g = grantsFor((f) => f.marker === id);
    return g.length ? { kind: "marker", id, grants: g } : { kind: "player", id };
  }
  return null;
}
/** Un marqueur n'écrit que pour les joueurs de sa partie, et seulement sur la journée concernée. */
function mayWrite(role, round, player) {
  if (role === "admin") return true;
  if (!role || role.kind !== "marker") return false;
  return role.grants.some((g) => g.round === round && g.flight.players.includes(player));
}

/* -------------------------------------------------------------- lecture */
async function readState(db, role) {
  const [players, teamMode, flights, adminHash, proposals, locked, payments, sc, an, ev] = await Promise.all([
    getSetting(db, "players", PLAYERS),
    // Le score d'équipe est le cumul des six nets, sans exception. La clé
    // reste lue pour les bases déjà en place, mais sa valeur est ignorée.
    Promise.resolve("all"),
    getSetting(db, "flights", {}),
    getSetting(db, "adminHash", null),
    getSetting(db, "proposals", {}),
    getSetting(db, "locked", {}),
    getSetting(db, "payments", { due: 0, rows: {} }),
    db.prepare(`SELECT round, player, hole, strokes FROM scores`).all(),
    db.prepare(`SELECT round, player, value FROM announces`).all(),
    db.prepare(`SELECT id, ts, round, kind, txt FROM events ORDER BY id DESC LIMIT 60`).all(),
  ]);
  // Les trois parcours portent désormais leurs vraies données : plus de pars à saisir.
  const rounds = ROUNDS;

  const scores = {};
  for (const r of sc.results || []) {
    const k = r.round + "-" + r.player;
    (scores[k] || (scores[k] = {}))[r.hole] = r.strokes;
  }
  const announces = {};
  for (const r of an.results || []) announces[r.round + "-" + r.player] = r.value;

  // Les jetons ne sortent que pour l'administrateur.
  const safeFlights = {};
  for (const [round, list] of Object.entries(flights))
    safeFlights[round] = list.map((f) =>
      role === "admin" ? f : { id: f.id, players: f.players, marker: f.marker });

  const meId = role && role !== "admin" ? role.id : null;
  const mePl = meId ? players.find((p) => p.id === meId) : null;
  return {
    hasAdmin: !!adminHash,
    role: role === "admin" ? "admin" : role && role.kind === "marker" ? "marker" : role ? "player" : "reader",
    me: meId,
    captainOf: mePl && mePl.cap ? mePl.eq : null,
    proposals, locked,
    myFlights: role && role !== "admin" && role.kind === "marker"
      ? role.grants.map((g) => ({ round: g.round, id: g.flight.id })) : [],
    // Les règlements ne regardent que l'organisateur : ils ne sortent pas autrement.
    ...(role === "admin" ? { payments } : {}),
    players, teamMode, rounds, flights: safeFlights, scores, announces,
    events: ev.results || [],
  };
}

/* ------------------------------------------------------------- le fil */
/* Les évènements remarquables sont établis ici, au moment où le score
   arrive. Tout le monde voit donc la même chose dans le même ordre, et
   un score saisi hors réseau produit son évènement à la synchronisation,
   avec le numéro du trou : « birdie au 7 » reste juste même en retard. */

const EQNOM = { b: "les Bleus", v: "les Verts" };

function exploit(coups, par) {
  if (coups === 1) return "Trou en un";
  const d = coups - par;
  if (d <= -3) return "Albatros";
  if (d === -2) return "Eagle";
  if (d === -1) return "Birdie";
  return null;
}
/** Coups rendus sur un trou, à la répartition habituelle par index de trou. */
function rendusTrou(ix, hcp) {
  const c = Math.max(0, Math.round(ix));
  return Math.floor(c / 18) + (hcp <= c % 18 ? 1 : 0);
}
/** Le barème personnel. Les faits de golf — trou en un, albatros, eagle,
 *  birdie — s'annoncent en brut, parce qu'ils sont remarquables quel que
 *  soit celui qui les réussit. Tout le reste se mesure au par personnel du
 *  joueur, c'est-à-dire au par du trou augmenté de ses coups rendus :
 *  deux coups en dessous est un exploit, trois au-dessus un naufrage, et
 *  ces deux seuils tombent au même rythme pour un index 3 et pour un
 *  index 30. Un par brut sur un par 4 ne dit rien de Fabrice ; pour
 *  Quentin C, qui y reçoit deux coups, c'est un très beau trou. */
const SOUS = 2;   // coups sous le par personnel qui valent une annonce
const AUDESSUS = 3;

const DIT = { 2: "deux", 3: "trois", 4: "quatre" };
function perso(coups, par, rendus) {
  const d = coups - par - rendus;
  if (d <= -SOUS) return ["exploit", `${DIT[Math.min(4, -d)] || "très loin"} sous son par`];
  if (d >= AUDESSUS) return ["degat", `${DIT[Math.min(4, d)] || "cinq ou plus"} au-dessus de son par`];
  return null;
}

/** Net d'un joueur sur les trous 1 à j, aux coups rendus de l'appli. */
const netJalon = (cartes, id, ix, j) => {
  const c = cartes[id] || {};
  let brut = 0;
  for (let h = 1; h <= j; h++) brut += c[h] || 0;
  return brut - Math.round(ix * j / 18);
};
const aTout = (cartes, id, j) => {
  const c = cartes[id] || {};
  for (let h = 1; h <= j; h++) if (!c[h]) return false;
  return true;
};

async function fil(db, roundId, playerId, hole, coups) {
  const R = ROUNDS.find((r) => r.id === roundId);
  const t = R && R.trous[hole - 1];
  if (!t) return;
  const players = await getSetting(db, "players", PLAYERS);
  const p = players.find((x) => x.id === playerId);
  if (!p) return;

  const nouveaux = [];
  const e = exploit(coups, t.par);
  if (e) {
    nouveaux.push(["exploit", `${e} de ${p.nom} au trou ${hole}`]);
  } else {
    const q = perso(coups, t.par, rendusTrou(p.ix, t.hcp));
    if (q) nouveaux.push([q[0], `${p.nom} : ${coups} au trou ${hole}, ${q[1]}`]);
  }

  /* Le net ne se compte pas en continu : il se lit à l'issue de l'aller,
     puis à l'issue du parcours. Deux annonces par jour, là où un calcul
     permanent ne produirait que du bruit — un joueur à trois trous dans
     le par battrait mécaniquement un joueur à douze trous à +2. */
  const sc = await db.prepare(`SELECT player, hole, strokes FROM scores WHERE round = ?`)
    .bind(roundId).all();
  const cartes = {};
  for (const l of sc.results || []) (cartes[l.player] || (cartes[l.player] = {}))[l.hole] = l.strokes;

  const n = R.trous.length;
  const jalons = n >= 18 ? [9, n] : [n];
  const suivi = await getSetting(db, "jalons", {});
  const vu = suivi[roundId] || { faits: [], eq: null };
  const engages = players.filter((x) => Object.keys(cartes[x.id] || {}).length);

  for (const j of jalons) {
    if (vu.faits.includes(j)) continue;
    if (engages.length < 8 || !engages.every((x) => aTout(cartes, x.id, j))) continue;

    const quand = j === n ? "À l'issue du parcours" : `Après ${j} trous joués`;
    const nets = engages.map((x) => ({ ...x, net: netJalon(cartes, x.id, x.ix, j) }));

    const tete = nets.slice().sort((a, b) => a.net - b.net)[0];
    nouveaux.push(["tete", `${quand}, ${tete.nom} mène le classement individuel en net`]);

    const tot = (q) => nets.filter((x) => x.eq === q).reduce((a, x) => a + x.net, 0);
    const [tb, tv] = [tot("b"), tot("v")];
    if (tb === tv) {
      nouveaux.push(["tete", `${quand}, les deux équipes sont à égalité`]);
    } else {
      const devant = tb < tv ? "b" : "v";
      const ecart = Math.abs(tb - tv);
      // « reprennent » n'a de sens que si l'autre camp menait au jalon précédent.
      const verbe = vu.eq && vu.eq !== devant ? "reprennent la tête"
        : vu.eq === devant ? "conservent la tête" : "prennent la tête";
      nouveaux.push(["tete", `${quand}, ${EQNOM[devant]} ${verbe} du classement, ` +
        `${ecart} coup${ecart > 1 ? "s" : ""} devant`]);
      vu.eq = devant;
    }
    vu.faits = [...vu.faits, j];
  }
  suivi[roundId] = vu;
  await setSetting(db, "jalons", suivi);

  if (!nouveaux.length) return;
  const ts = Date.now();
  await db.batch(nouveaux.map(([kind, txt]) =>
    db.prepare(`INSERT INTO events (ts, round, kind, txt) VALUES (?1, ?2, ?3, ?4)`)
      .bind(ts, roundId, kind, txt)));
}

/* --------------------------------------------------------------- routes */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (!env.DB) return bad("Base de données non reliée.", 500);
    await init(env.DB);
    const db = env.DB;
    const role = await auth(req, db);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    try {
      switch (url.pathname) {
        case "/api/state":
          return json(await readState(db, role));

        /* --- première mise en route : on fixe le code d'administration --- */
        case "/api/claim": {
          if (await getSetting(db, "adminHash", null)) return bad("Déjà configuré.", 409);
          const code = String(body.code || "");
          if (code.length < 4) return bad("Code trop court : 4 caractères au minimum.");
          await setSetting(db, "adminHash", await sha(code));
          return json({ ok: true });
        }
        case "/api/login":
          return json({ ok: (await sha(String(body.code || ""))) === (await getSetting(db, "adminHash", "")) });

        /* --- saisie --- */
        case "/api/score": {
          const { round, player, hole } = body;
          const strokes = Number(body.strokes);
          if (!mayWrite(role, round, player)) return bad("Vous ne marquez pas ce joueur.", 403);
          if (!round || !player || !hole) return bad("Requête incomplète.");
          if (strokes > 0) {
            const n = Math.min(20, Math.max(1, strokes));
            // On ne refait pas le fil quand le marqueur réenregistre la même
            // valeur : seul un score qui change produit un évènement.
            const avant = await db.prepare(
              `SELECT strokes FROM scores WHERE round=? AND player=? AND hole=?`)
              .bind(round, player, hole).first();
            await db.prepare(`INSERT INTO scores (round,player,hole,strokes) VALUES (?1,?2,?3,?4)
                              ON CONFLICT(round,player,hole) DO UPDATE SET strokes = ?4`)
              .bind(round, player, hole, n).run();
            if (!avant || avant.strokes !== n) {
              try { await fil(db, round, player, Number(hole), n); } catch { /* le fil ne bloque jamais un score */ }
            }
          } else {
            await db.prepare(`DELETE FROM scores WHERE round=? AND player=? AND hole=?`)
              .bind(round, player, hole).run();
          }
          return json({ ok: true });
        }
        case "/api/announce": {
          const { round, player } = body;
          const v = Number(body.value);
          if (!mayWrite(role, round, player)) return bad("Vous ne marquez pas ce joueur.", 403);
          if (v > 0)
            await db.prepare(`INSERT INTO announces (round,player,value) VALUES (?1,?2,?3)
                              ON CONFLICT(round,player) DO UPDATE SET value = ?3`)
              .bind(round, player, Math.min(200, Math.max(30, v))).run();
          else
            await db.prepare(`DELETE FROM announces WHERE round=? AND player=?`).bind(round, player).run();
          return json({ ok: true });
        }

        /* --- proposition d'un capitaine : ses six joueurs répartis dans les trois parties --- */
        case "/api/proposal": {
          const players = await getSetting(db, "players", PLAYERS);
          const me = role && role !== "admin" ? players.find((p) => p.id === role.id) : null;
          const team = String(body.team || "");
          if (role !== "admin" && !(me && me.cap && me.eq === team))
            return bad("Réservé au capitaine de cette équipe.", 403);
          if (!body.round) return bad("Parcours manquant.");
          if (role !== "admin") {
            const lk = await getSetting(db, "locked", {});
            if (lk[body.round]) return bad("Cette journée a été validée par l'organisateur.", 403);
          }
          const mine = new Set(players.filter((p) => p.eq === team).map((p) => p.id));
          const groups = (body.flights || []).slice(0, 3).map((g) =>
            (g || []).filter((x) => mine.has(x)).slice(0, 2));
          const seen = new Set();
          for (const g of groups) for (const x of g) {
            if (seen.has(x)) return bad("Un joueur figure dans deux parties.");
            seen.add(x);
          }
          const all = await getSetting(db, "proposals", {});
          all[body.round] = { ...(all[body.round] || {}), [team]: groups };
          await setSetting(db, "proposals", all);
          return json({ ok: true });
        }

        /* --- administration --- */
        case "/api/players": {
          if (role !== "admin") return bad("Réservé à l'administrateur.", 403);
          if (!Array.isArray(body.players)) return bad("Liste de joueurs attendue.");
          await setSetting(db, "players", body.players);
          // teamMode n'est plus réglable : le cumul des six nets fait foi.
          return json({ ok: true });
        }
        case "/api/flights": {
          if (role !== "admin") return bad("Réservé à l'administrateur.", 403);
          const all = await getSetting(db, "flights", {});
          const prev = all[body.round] || [];
          all[body.round] = (body.flights || []).map((f, i) => ({
            id: f.id || "p" + (i + 1),
            players: (f.players || []).filter(Boolean),
            marker: f.marker || null,
            // on conserve le jeton d'une partie déjà créée, sauf demande explicite
            token: (!f.rotate && (prev.find((p) => p.id === (f.id || "p" + (i + 1))) || {}).token) || token(),
          }));
          await setSetting(db, "flights", all);
          const complete = all[body.round].length === 3 &&
            all[body.round].every((f) => f.players.length === 4);
          const lk = await getSetting(db, "locked", {});
          if (complete !== !!lk[body.round]) {
            lk[body.round] = complete;
            await setSetting(db, "locked", lk);
          }
          return json({ ok: true, flights: all[body.round], locked: complete });
        }
        /* --- règlements : lecture et écriture réservées à l'organisateur --- */
        case "/api/payments": {
          if (role !== "admin") return bad("Réservé à l'administrateur.", 403);
          const players = await getSetting(db, "players", PLAYERS);
          const ids = new Set(players.map((p) => p.id));
          const cur = await getSetting(db, "payments", { due: 0, rows: {} });
          const next = { due: cur.due || 0, rows: { ...(cur.rows || {}) } };
          if (body.due !== undefined) {
            const d = Number(body.due);
            if (!isFinite(d) || d < 0) return bad("Montant dû invalide.");
            next.due = Math.round(d * 100) / 100;
          }
          if (body.player !== undefined) {
            if (!ids.has(body.player)) return bad("Joueur inconnu.");
            const list = (next.rows[body.player] || []).slice();
            if (body.add) {
              const a = Number(body.add.a);
              if (!isFinite(a) || a <= 0) return bad("Montant invalide.");
              list.push({ d: String(body.add.d || "").slice(0, 10), a: Math.round(a * 100) / 100 });
              list.sort((x, y) => String(x.d).localeCompare(String(y.d)));
            } else if (body.remove !== undefined) {
              const i = Number(body.remove);
              if (i >= 0 && i < list.length) list.splice(i, 1);
            }
            if (list.length) next.rows[body.player] = list;
            else delete next.rows[body.player];
          }
          await setSetting(db, "payments", next);
          return json({ ok: true, payments: next });
        }
        case "/api/lock": {
          if (role !== "admin") return bad("Réservé à l'administrateur.", 403);
          if (!body.round) return bad("Parcours manquant.");
          const lk = await getSetting(db, "locked", {});
          lk[body.round] = !!body.locked;
          await setSetting(db, "locked", lk);
          return json({ ok: true });
        }
        case "/api/clear": {
          if (role !== "admin") return bad("Réservé à l'administrateur.", 403);
          if (!body.round) return bad("Parcours manquant.");
          if (role !== "admin") {
            const lk = await getSetting(db, "locked", {});
            if (lk[body.round]) return bad("Cette journée a été validée par l'organisateur.", 403);
          }
          await db.batch([
            db.prepare(`DELETE FROM scores WHERE round = ?`).bind(body.round),
            db.prepare(`DELETE FROM announces WHERE round = ?`).bind(body.round),
            db.prepare(`DELETE FROM events WHERE round = ?`).bind(body.round),
          ]);
          // Les jalons déjà annoncés repartent de zéro avec les scores.
          const jl = await getSetting(db, "jalons", {});
          delete jl[body.round];
          await setSetting(db, "jalons", jl);
          return json({ ok: true });
        }
        default:
          return bad("Route inconnue.", 404);
      }
    } catch (e) {
      return bad("Erreur serveur : " + (e && e.message ? e.message : String(e)), 500);
    }
  },
};
