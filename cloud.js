// The place your devices share, for the website and the extension. cloud.py on the PC and Cloud.kt on the phone do the same.

import home from "./place.js";
import { readStyle, sameStyle } from "./style.js";

/** Something to tell the person. The words are ready to show. */
export class Problem extends Error {}
/** No internet, or the database rests. Everything here goes on, and is shared later. */
export class Offline extends Problem {}

// ---------- what this browser keeps ----------
let opened;
function store(mode, work) {
  opened ??= new Promise((done, failed) => {
    const ask = indexedDB.open("echoS", 1);
    ask.onupgradeneeded = () => ask.result.createObjectStore("kept");
    ask.onsuccess = () => done(ask.result);
    ask.onerror = () => failed(ask.error);
  });
  return opened.then(base => new Promise((done, failed) => {
    const change = base.transaction("kept", mode), ask = work(change.objectStore("kept"));
    change.oncomplete = () => done(ask.result);
    change.onerror = change.onabort = () => failed(change.error);
  }));
}
export const kept = {
  get: (name, otherwise) => store("readonly", box => box.get(name)).then(found => found ?? otherwise),
  set: (name, value) => store("readwrite", box => box.put(value, name)),
  delete: name => store("readwrite", box => box.delete(name)),
  names: start => store("readonly", box => box.getAllKeys(IDBKeyRange.bound(start, start + "\uffff"))),
};
/** Only one tab at a time may change the same thing. */
const alone = (name, work) => navigator.locks.request(`echoS ${name}`, work);
/** Changes a kept value, and gives the new one. */
export const change = (name, otherwise, how) => alone(name, async () => {
  const value = how(await kept.get(name, otherwise));
  await kept.set(name, value);
  return value;
});

export async function finger(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// ---------- the database ----------
async function post(place, path, body, token) {
  let answer, text;
  try {
    answer = await fetch(place.url + path, { method: "POST", body: JSON.stringify(body), headers: {
      "Content-Type": "application/json", apikey: place.key, ...(token && { Authorization: `Bearer ${token}` }) } });
    text = await answer.text();
  } catch {
    throw new Offline("I can't reach your shared subs. Check your internet.");
  }
  let data = null;
  try { data = JSON.parse(text); } catch { /* an error page */ }
  return { code: answer.status, text, data };
}

export const cloud = {
  /** This echoS knows its database, so an email and a password are enough. */
  known: !!home.url,
  /** Who is signed in, or null. */
  account: () => kept.get("session", null),

  async signIn({ url = home.url, key = home.key, email, password }) {
    const place = { url: String(url).trim().match(/^(https:\/\/[\w.-]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)(?:\/.*)?$/)?.[1], key: String(key).trim() };
    if (!place.url) throw new Problem("The project address starts with https:// and ends in .supabase.co.");
    if (place.key.startsWith("sb_secret_")) throw new Problem("That is the secret key. Never use it in an app. Copy the publishable key, which starts with sb_publishable_.");
    const { code, text, data } = await post(place, "/auth/v1/token?grant_type=password", { email: email.trim(), password });
    if (code !== 200) throw new Problem(/invalid_credentials|Invalid login/.test(text) ? "The email or password is wrong."
      : /not.confirmed/.test(text) ? "Confirm your email address first."
      : code === 401 ? "The project does not accept this key. Copy the publishable key again." : `The project answered with problem ${code}. Check the address.`);
    await alone("session", async () => {
      if ((await kept.get("user")) !== data.user.id) { // nothing from another account may be mixed in
        await kept.delete("state");
        await kept.set("user", data.user.id);
      }
      await this.keep(place, email.trim(), data);
    });
  },

  keep: (place, email, data) => kept.set("session", { ...place, email, refresh: data.refresh_token, token: data.access_token,
    until: Date.now() + (data.expires_in - 120) * 1000 }),

  /** What is in this browser stays. */
  signOut: () => alone("session", () => kept.delete("session")),

  /** A pass for the database. old is one that was refused. */
  token: old => alone("session", async () => {
    const now = await kept.get("session");
    if (!now) throw new Problem("Sign in first.");
    if (now.token !== old && Date.now() < now.until) return now;
    const { code, data } = await post(now, "/auth/v1/token?grant_type=refresh_token", { refresh_token: now.refresh });
    if ([400, 401, 403].includes(code)) {
      await kept.delete("session");
      throw new Problem("You were signed out. Sign in again.");
    }
    if (code !== 200) throw new Offline(`Your shared database has a problem (${code}). echoS tries again later.`);
    await cloud.keep(now, now.email, data);
    return kept.get("session");
  }),

  async call(name, body) {
    let pass = await this.token();
    let answer = await post(pass, `/rest/v1/rpc/${name}`, body, pass.token);
    if (answer.code === 401) {
      pass = await this.token(pass.token);
      answer = await post(pass, `/rest/v1/rpc/${name}`, body, pass.token);
    }
    if (answer.code === 404) throw new Problem("The database is not set up yet. Run database_setup.sql in the SQL Editor of your project.");
    if (answer.code >= 300) throw new Offline(`Your shared database has a problem (${answer.code}). echoS tries again later.`);
    return answer.data;
  },

  /** Everything that changed after number "since", oldest first, at most 20 at once. */
  pull: since => cloud.call("echos_pull", { since }),
  /** Saves one document. null as data deletes it. Gives null when expected is given and another device was first. */
  put: (kind, id, data, expected = null) => cloud.call("echos_put", { doc_kind: kind, doc_id: id, doc_data: data, expected }),
};

// ---------- the context ----------
export const EMPTY_PACK = { name: "My words", about: "", on: true, members: {}, words: {}, waiting: [] };

/** The database forgets the order of names, so words travel as a list. */
const sharedPack = pack => ({ ...pack, members: Object.entries(pack.members), words: Object.entries(pack.words) });
const readPack = data => ({ name: data.name, about: data.about ?? "", on: data.on, waiting: data.waiting,
  members: Object.fromEntries(data.members), words: Object.fromEntries(data.words) });

/** What I changed since base is done again on theirs. */
function mergeWords(base, mine, theirs) {
  const result = Object.fromEntries(Object.entries(theirs).filter(([ko]) => !(ko in base && !(ko in mine))));
  for (const [ko, en] of Object.entries(mine)) if (ko in base ? base[ko] !== en : !(ko in theirs)) result[ko] = en;
  return result;
}

export function mergePack(base, mine, theirs) {
  const result = { ...theirs };
  for (const name of ["name", "about", "on"]) if (name in base && mine[name] !== base[name]) result[name] = mine[name];
  for (const group of ["members", "words"]) result[group] = mergeWords(base[group] ?? {}, mine[group], theirs[group]);
  const fixes = pack => Object.fromEntries((pack.waiting ?? []).map(w => [JSON.stringify([w.ko, w.old, w.new]), ""]));
  result.waiting = Object.keys(mergeWords(fixes(base), fixes(mine), fixes(theirs))).slice(-50).map((text, i) => {
    const [ko, old, now] = JSON.parse(text);
    return { id: i + 1, ko, old, new: now };
  });
  return result;
}

const samePack = (a, b) => {
  const plain = pack => JSON.stringify([pack.name, pack.about, pack.on, ...["members", "words"].map(g => Object.entries(pack[g]).sort()),
    pack.waiting.map(w => [w.ko, w.old, w.new]).sort()]);
  return plain(a) === plain(b);
};

/** What is live now or soon, from the last look of any device. An old look can't say what is live now. */
export function currentLives(found, now = Date.now() / 1000) {
  const fresh = now - (found?.at ?? 0) < 40 * 60;
  return (found?.rows ?? []).filter(r => r.live ? fresh : r.starts > now - 3 * 3600 && r.starts < now + 14 * 86400)
    .sort((a, b) => b.live - a.live || a.starts - b.starts);
}

// ---------- sharing ----------
const FRESH = { device: "", since: 0, others: {}, subs: {}, removed: {}, pack: null, packRev: 0, style: null, list: "", problem: "", last: 0 };

export const shared = {
  state: () => kept.get("state", FRESH),

  /** gone: removed here. back: wanted again. dirty: subs that were made or changed here. */
  tell: (name, id) => change("queue", { gone: [], back: [], dirty: [] }, queue => {
    if (name === "gone") queue = { gone: queue.gone, back: queue.back.filter(i => i !== id), dirty: queue.dirty.filter(i => i !== id) };
    if (name === "back") queue = { ...queue, gone: queue.gone.filter(i => i !== id) };
    return { ...queue, [name]: [...queue[name].filter(i => i !== id), id] };
  }),
  told: (name, id) => change("queue", { gone: [], back: [], dirty: [] }, queue => ({ ...queue, [name]: queue[name].filter(i => i !== id) })),

  /** Asks the PC to do something. It does so when it is on. */
  askPc: (action, value) => cloud.put("request", crypto.randomUUID(), { to: "pc", action, value }),

  /** Bring everything here and there up to date. own gives what this browser makes, or nothing for the extension. */
  sync: (own = null) => alone("sync", async () => {
    if (!await cloud.account()) return;
    const state = await shared.state();
    state.device ||= `browser-${crypto.randomUUID().slice(0, 8)}`;
    try {
      for (let rows; (rows = await cloud.pull(state.since)).length;) {
        for (const row of rows) {
          try {
            await take(state, row, own);
          } catch (error) { // one odd document must not stop the rest
            if (error instanceof Problem) throw error;
            console.warn("echoS skipped a shared", row.kind, error);
          }
          state.since = row.rev;
        }
        await kept.set("state", state);
      }
      await send(state, own);
      Object.assign(state, { problem: "", last: Date.now() });
    } catch (problem) {
      if (!(problem instanceof Problem)) throw problem;
      state.problem = problem.message;
      throw problem;
    } finally {
      await kept.set("state", state);
    }
  }),
};

async function take(state, { kind, id, data, rev }, own) {
  const mine = data?.by === state.device;
  if (kind === "list" && id !== state.device) {
    if (data) state.others[id] = { ...data, videos: data.videos.filter(v => /^[\w-]{11}$/.test(v.id)) }; else delete state.others[id];
  } else if (kind === "subs" && /^[\w-]{11}$/.test(id) && !mine) {
    if (data) {
      await kept.set(`subs ${id}`, data.lines.map(l => ({ start: Number(l.start), end: Number(l.end), text: String(l.text), ko: String(l.ko ?? ""),
        lane: l.lane === "top" ? "top" : "bottom" })));
      state.subs[id] = rev;
    } else {
      await kept.delete(`subs ${id}`);
      delete state.subs[id];
    }
  } else if (kind === "context" && id === "pack" && data) {
    await sharePack(state, readPack(data), rev);
  } else if (kind === "style" && id === "style" && data) {
    // Mine stays only when I changed it here since the last time. It is sent in the same round.
    await change("style", null, now => own?.style && now && state.style && !sameStyle(now, state.style) ? now : readStyle(data));
    state.style = readStyle(data);
  } else if (kind === "live" && id === "now" && data) { // the newest look counts
    const rows = data.rows.filter(r => /^[\w-]{11}$/.test(r.id)).map(r => ({ id: r.id, title: String(r.title), title_en: String(r.title_en ?? ""),
      channel: String(r.channel ?? ""), live: !!r.live, starts: Number(r.starts) || 0 }));
    await change("lives", null, old => data.at > (old?.at ?? 0) ? { at: data.at, rows } : old);
    state.lives = data.at;
  } else if (kind === "removed" && /^[\w-]{11}$/.test(id)) {
    if (!data) delete state.removed[id];
    else {
      state.removed[id] = true;
      if (!mine) await own?.removed(id);
    }
  }
}

/** Brings both contexts together, and sends ours when it has something new. */
async function sharePack(state, theirs, rev) {
  let both;
  await change("pack", null, mine => both = mine ? mergePack(state.pack ?? {}, mine, theirs) : theirs);
  Object.assign(state, { pack: theirs, packRev: rev });
  if (samePack(both, theirs)) return;
  const saved = await cloud.put("context", "pack", sharedPack(both), rev);
  if (saved) Object.assign(state, { pack: both, packRev: saved }); // else another device was first, and its version comes with the next round
}

async function send(state, own) {
  const { gone, back, dirty } = await kept.get("queue", { gone: [], back: [], dirty: [] });
  for (const id of back) {
    await cloud.put("removed", id, null);
    delete state.removed[id];
    await shared.told("back", id);
  }
  for (const id of gone) {
    await cloud.put("subs", id, null);
    await cloud.put("removed", id, { by: state.device });
    state.removed[id] = true;
    delete state.subs[id];
    await shared.told("gone", id);
  }
  for (const id of dirty) {
    const lines = await kept.get(`subs ${id}`);
    await shared.told("dirty", id); // before sending, so a change in the meantime is sent again
    if (!lines) continue;
    try {
      state.subs[id] = await cloud.put("subs", id, { by: state.device, lines });
    } catch (problem) {
      await shared.tell("dirty", id);
      throw problem;
    }
  }
  const pack = await kept.get("pack", null);
  if (pack && !state.pack) {
    const saved = await cloud.put("context", "pack", sharedPack(pack), 0);
    if (saved) Object.assign(state, { pack, packRev: saved });
  } else if (pack && !samePack(pack, state.pack)) await sharePack(state, state.pack, state.packRev);
  if (!own) return;
  const style = own.style && await kept.get("style", null); // the extension only follows
  if (style && !(state.style && sameStyle(style, state.style))) {
    await cloud.put("style", "style", readStyle(style));
    state.style = style;
  }
  const lives = await kept.get("lives", null);
  if (lives && lives.at > (state.lives ?? 0) && (lives.rows.length || state.hadLives)) { // nothing before and nothing now is no news
    await cloud.put("live", "now", { by: state.device, ...lives });
    Object.assign(state, { lives: lives.at, hadLives: lives.rows.length > 0 });
  }
  const list = await own.list(); // last, so the subs are there before a device reads that they are ready
  if (JSON.stringify(list) === state.list) return;
  await cloud.put("list", state.device, list);
  state.list = JSON.stringify(list);
}
