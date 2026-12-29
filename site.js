// The website without a program on the PC: this browser makes the subs with your own Gemini key.
// It answers the same questions as helper.py, so page.js works with both.
import * as making from "./making.js";
import { cloud, shared, kept, change, finger, Problem, Offline, EMPTY_PACK, currentLives } from "./cloud.js";
import { readStyle } from "./style.js";

const FREE = 20; // reported by developers. Google does not publish it
const GOOGLE = "https://generativelanguage.googleapis.com/v1/models";
const wait = seconds => new Promise(done => setTimeout(done, seconds * 1000));
const WAITS = globalThis.echoSWaits ?? [65, 130, 260]; // seconds. Over a minute, because of the limit for one minute
const now = () => Date.now() / 1000;

// ---------- this browser's own videos ----------
const own = () => kept.get("videos", []);
const setVideo = (id, changes) => change("videos", [], list => list.map(v => v.id === id ? { ...v, ...changes } : v));
const addVideo = video => change("videos", [], list => [{ message: "", done: 0, total: 0, ready_until: 0, made: 0, maker: "gemini", ...video }, ...list.filter(v => v.id !== video.id)]);

async function forget(id) {
  await change("videos", [], list => list.filter(v => v.id !== id));
  for (const name of [`subs ${id}`, `words ${id}`, ...await kept.names(`piece ${id} `), ...await kept.names(`model ${id} `)]) await kept.delete(name);
}

/** What the sharing needs to know about this browser. */
const device = {
  style: !globalThis.chrome?.runtime?.id, // only the page changes the style, the extension follows
  removed: async id => { if ((await own()).find(v => v.id === id)?.status !== "working") await forget(id); },
  list: async () => {
    const { day, used, busy } = await count();
    const videos = (await own()).filter(v => !["ask", "skipped"].includes(v.status));
    return { name: "Browser", videos, requests: { key: await mark(), day, used, busy } };
  },
};

let sharing = null;
/** Never throws: without internet everything goes on here. */
function share() {
  return sharing ??= shared.sync(device).catch(problem => { if (!(problem instanceof Problem)) console.error(problem); }).finally(() => { sharing = null; });
}

// ---------- your keys, kept only in this browser ----------
const keys = () => kept.get("keys", {});
const mark = async () => { const { gemini } = await keys(); return gemini ? (await finger(`echoS ${gemini}`)).slice(0, 12) : ""; };

/** Google starts a new day at midnight in California. */
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** The requests of this browser today. */
const count = ({ answered = 0, busy = 0, limit = 0 } = {}) => change("count", {}, old => {
  const day = today(), same = old.day === day;
  return { day, limit: limit || old.limit || 0, used: Math.max((same ? old.used : 0) + answered, limit), busy: (same ? old.busy : 0) + busy };
});

/** One count for all devices that use the same key. */
async function countOfAll() {
  const mine = await count(), key = await mark(), { others } = await shared.state();
  const same = Object.values(others).map(d => d.requests).filter(r => r && key && r.key === key && r.day === mine.day);
  const free = mine.limit || FREE, used = mine.used + same.reduce((sum, r) => sum + r.used, 0);
  return { used: mine.limit ? Math.min(used, free) : used, free, sure: !!mine.limit, busy: mine.busy + same.reduce((sum, r) => sum + r.busy, 0) };
}

// ---------- Gemini ----------
/** later = the same request may work in a few minutes. other = another model may do it now. */
class Refused extends Error { constructor(message, later, other = later) { super(message); Object.assign(this, { later, other }); } }

// Which model to ask. One that is busy or used up rests, so no request is wasted on it.
const PAUSE = globalThis.echoSPause ?? 60_000, GAP = globalThis.echoSGap ?? 6; // milliseconds for a busy one, seconds between the first parts
const resting = new Map(); // model → when it may be asked again
const usedUp = async model => {
  const { limit, used } = await count();
  return (resting.get(model)?.until ?? 0) > Date.now() && resting.get(model).long || model === making.MODEL && limit > 0 && used >= limit;
};
const rest = (model, long) => resting.set(model, { until: Date.now() + (long ? 6 * 3600_000 : PAUSE), long });
async function nextModel(tried) {
  for (const model of making.MODELS) if (!tried.has(model) && !await usedUp(model) && (resting.get(model)?.until ?? 0) <= Date.now()) return model;
  return null;
}

async function gemini(model, body, counts = true) {
  const { gemini: key } = await keys(), best = counts && model === making.MODEL;
  if (!key) throw new Refused("Add your Gemini key in Settings first.", false);
  let answer, text;
  try { // in small pieces, because a browser gives up when nothing arrives for minutes
    answer = await fetch(`${GOOGLE}/${model}:streamGenerateContent?alt=sse`, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "x-goog-api-key": key } });
    text = await answer.text();
  } catch {
    if (best) await count({ busy: 1 });
    if (counts) rest(model);
    throw new Refused("The connection to Google was lost.", true);
  }
  const code = answer.status;
  if (code === 200) {
    if (best) await count({ answered: 1 });
    return making.answerText(text.split(/\r?\n/).filter(row => row.startsWith("data:")).map(row => JSON.parse(row.slice(5))));
  }
  const limit = code === 429 ? making.dailyLimit(text) : null;
  if (best) await count(limit ? { limit } : code >= 500 ? { busy: 1 } : code !== 429 ? { answered: 1 } : {});
  if (counts && (code === 429 || code >= 500)) rest(model, !!limit);
  else if (counts && (code === 404 || !best)) rest(model, true); // this one can't do it
  if (limit) throw new Refused("You used all free requests of today. New ones come at midnight in California.", false, true);
  if (code === 429) throw new Refused("You reached the free limit for now.", true);
  if ([400, 401, 403].includes(code)) throw new Refused("Google refused. Check your Gemini key, and that the video is public.", false, counts && !best);
  if (code === 404) throw new Refused("Google can't find the model or the video.", false, true);
  throw new Refused("Google is too busy right now.", true);
}

/** Asks the best model that has room. When none has, we wait and try again a few times. Returns the answer and the model. */
async function patiently(id, body, run) {
  for (const seconds of [...WAITS, null]) {
    const tried = new Set();
    let problem = new Refused("Google is too busy right now.", true);
    for (let model; (model = await nextModel(tried));) {
      tried.add(model);
      try {
        return [await gemini(model, body), model];
      } catch (refused) {
        if (!(refused instanceof Refused) || !refused.other || run.stopped) throw refused;
        if (refused.later) problem = refused;
      }
    }
    if ((await Promise.all(making.MODELS.map(usedUp))).every(Boolean)) throw new Refused("You used all free requests of today. New ones come at midnight in California.", false);
    if (seconds === null) throw problem;
    await setVideo(id, { message: `${problem.message} Trying again in ${Math.floor(seconds / 60) + 1} min.` });
    await wait(seconds);
    if (run.stopped) throw problem;
  }
}

async function make(video) {
  const { id } = video, pieces = making.splitVideo(Math.floor(video.seconds));
  // A video keeps the words it started with. Otherwise a new word would not fit its finished parts.
  let words = await kept.get(`words ${id}`);
  if (!words) {
    const pack = await kept.get("pack", EMPTY_PACK);
    words = pack.on ? { about: pack.about, words: ["members", "words"].flatMap(g => Object.entries(pack[g])).map(([ko, en]) => `${ko} = ${en}`).join("\n") } : { about: "", words: "" };
    await kept.set(`words ${id}`, words);
  }
  const finished = async () => {
    const found = await Promise.all(pieces.map(async ([start]) => [start, await kept.get(`piece ${id} ${start}`)]));
    return found.filter(([, lines]) => lines);
  };
  const show = async (status, message, more = {}) => {
    const done = await finished(), have = new Set(done.map(([start]) => start));
    const missing = pieces.find(([start]) => !have.has(start));
    if (done.length) {
      const lines = making.joinPieces(done).map(l => ({ start: l.start, end: l.end, text: l.text, ko: l.ko, lane: l.source === "screen" ? "top" : "bottom" }));
      await kept.set(`subs ${id}`, lines);
      await shared.tell("dirty", id);
    }
    await setVideo(id, { status, message, done: done.length, total: pieces.length, ready_until: status === "ready" ? 0 : missing ? missing[0] : video.seconds, ...more });
    share();
  };
  await show("working", "");
  if (!video.title_en && making.needsEnglish(video.title)) try { // a title never stops the real work
    const title = JSON.parse(await gemini(making.TITLES_MODEL, making.titleRequest(video.title, words.words), false))[0];
    await setVideo(id, { title_en: String(title).trim().slice(0, 200) });
  } catch { /* it keeps its own title */ }

  const have = new Set((await finished()).map(([start]) => start)), todo = pieces.filter(([start]) => !have.has(start));
  const run = { stopped: "" }, failed = [];
  const worker = async index => {
    await wait(index * GAP); // if Google is busy, only the first part finds out
    for (let piece; !run.stopped && (piece = todo.shift());) {
      try {
        const [from, to] = making.askedPart(piece, Math.floor(video.seconds));
        const [text, model] = await patiently(id, making.subsRequest(id, from, to, making.promptFor(from, to, words.about, words.words)), run);
        await kept.set(`piece ${id} ${piece[0]}`, making.readPiece(text, piece, Math.floor(video.seconds)));
        await kept.set(`model ${id} ${piece[0]}`, model);
      } catch (problem) {
        if (problem instanceof Refused) run.stopped ||= problem.message; // start nothing new, but let running parts finish, because their requests are spent
        else failed.push(`${making.clock(piece[0])} to ${making.clock(piece[1])}`); // an odd answer costs only this part
      }
      await show("working", "");
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker)); // more would pass the free limit for one minute
  if (run.stopped) return show("paused", run.stopped);
  const light = (await Promise.all(pieces.map(([start]) => kept.get(`model ${id} ${start}`)))).filter(m => m?.includes("lite")).length;
  // You should know when the lighter model did it, because its subs can be worse.
  if (!failed.length) return show("ready", !light ? "Made in your browser." : `Made in your browser${light < pieces.length ? ", partly" : ""} with the lighter Gemini model.`, { made: now() });
  return show((await finished()).length ? "incomplete" : "failed", `These parts did not work: ${failed.sort().join(", ")}`);
}

/** Makes the waiting videos one after another. Only one tab does this. */
export function work() {
  return navigator.locks.request("echoS making", { ifAvailable: true }, async lock => {
    if (!lock) return;
    // A video that was busy when the last tab was closed goes on. Its finished parts are not made again.
    await change("videos", [], list => list.map(v => v.status === "working" ? { ...v, status: "waiting" } : v));
    for (let next; (next = (await own()).findLast(v => v.status === "waiting"));) {
      try {
        await make(next);
      } catch (problem) {
        console.error(problem);
        await setVideo(next.id, { status: "failed", message: "Something unexpected went wrong. Try again." });
      }
    }
  });
}

// ---------- YouTube ----------
async function youTube(path, query, key) {
  key ??= (await keys()).youtube;
  if (!key) throw new Problem("Add your YouTube key in Settings first. echoS needs it to read a video's length.");
  let answer;
  try {
    answer = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...query, key })}`);
  } catch {
    throw new Problem("I can't reach YouTube. Check your internet.");
  }
  const { status: code } = answer;
  if (code === 200) return (await answer.json()).items ?? [];
  throw Object.assign(new Problem([400, 401].includes(code) ? "YouTube did not accept the key. Check it in Settings."
    : code === 403 ? "YouTube refused. Turn on “YouTube Data API v3” for this key, or wait until tomorrow if it is used up."
    : code === 404 ? "YouTube can't find that." : `YouTube had a problem (${code}). Try again later.`), { code });
}

async function videosOf(ids) {
  if (!ids.length) return [];
  return (await youTube("videos", { part: "snippet,contentDetails,liveStreamingDetails", id: ids.slice(0, 50).join(","), hl: "en" })).map(item => {
    const { title, localized, liveBroadcastContent } = item.snippet, english = localized?.title ?? "";
    return { id: item.id, title, title_en: english !== title && !making.needsEnglish(english) ? english : "",
      seconds: making.parseDuration(item.contentDetails.duration), hasSubs: item.contentDetails.caption === "true", finished: (liveBroadcastContent ?? "none") === "none",
      published: Date.parse(item.snippet.publishedAt) / 1000 || 0, channel: item.snippet.channelTitle ?? "", live: liveBroadcastContent === "live",
      starts: Date.parse(item.liveStreamingDetails?.actualStartTime ?? item.liveStreamingDetails?.scheduledStartTime) / 1000 || 0 };
  });
}

/** Languages of the subs that the uploader added, without YouTube's automatic ones. null when YouTube doesn't tell. */
async function subLanguages(video) {
  if (!video.hasSubs) return [];
  try {
    const items = await youTube("captions", { part: "snippet", videoId: video.id });
    return [...new Set(items.map(i => i.snippet).filter(s => String(s.trackKind).toLowerCase() !== "asr").map(s => s.language))].sort();
  } catch (problem) {
    if (problem.code >= 400 && problem.code <= 404) return null;
    throw problem;
  }
}

/** Looks for new uploads. This spends no Gemini requests. */
async function look() {
  if (!(await keys()).youtube) {
    if (!await hasPc()) throw new Problem("Add your YouTube key in Settings first, so echoS can look for new videos.");
    await shared.askPc("look", true);
    return { new: 0, asked: true };
  }
  const channels = await channelsHere();
  if (channels.length) await kept.set("looked", now());
  let found = 0;
  const lives = [];
  for (const channel of channels) {
    const seen = new Set(await kept.get("seen", []));
    const ids = (await latest(channel)).filter(id => !seen.has(id));
    for (const video of await videosOf(ids)) {
      if (!video.finished || !video.seconds) { // a premiere or live stream: look again next time
        const { id, title, title_en, channel, live, starts } = video;
        if (!video.finished && !making.looksLikeMusic(title)) lives.push({ id, title, title_en, channel, live, starts });
        continue;
      }
      const [status, message] = making.newUpload(video.title, video.seconds, await subLanguages(video)) ?? [""];
      await change("seen", [], list => [...list, video.id].slice(-500));
      if (!status || (await overview()).videos.some(v => v.id === video.id)) continue;
      await addVideo({ id: video.id, title: video.title, title_en: video.title_en, seconds: video.seconds, published: video.published, status, message, added: now() });
      found++;
    }
  }
  if (channels.length) await kept.set("lives", { at: Math.floor(now()), rows: lives });
  return { new: found };
}
/** The upload date of videos that came without one, so the list can be sorted by it. */
async function findDates() {
  const todo = (await own()).filter(v => !v.published && !v.noDate).map(v => v.id).slice(0, 50);
  const found = new Map((await videosOf(todo)).map(v => [v.id, v.published]));
  for (const id of todo) await setVideo(id, { published: found.get(id) ?? 0, noDate: !found.get(id) });
}

/** While the page is open, it looks every 5 minutes by itself. */
async function lookNow() {
  if ((await keys()).youtube && now() - await kept.get("looked", 0) > 300)
    await look().then(findDates).catch(problem => { if (!(problem instanceof Problem)) console.error(problem); });
}
const latest = async channel => (await youTube("playlistItems", { part: "contentDetails", playlistId: channel.uploads, maxResults: 10 })).map(i => i.contentDetails.videoId);

async function follow(channel) {
  const all = await latest(channel), lives = new Set((await videosOf(all)).filter(v => !v.finished).map(v => v.id));
  const old = all.filter(id => !lives.has(id)); // old videos count as seen, so only new ones appear. A live is not old
  await change("seen", [], list => [...new Set([...list, ...old])].slice(-500));
  await change("channels", [], list => [...list.filter(c => c.id !== channel.id), channel]);
}

/** The first time, the channels of the PC are taken over. */
async function channelsHere() {
  if (!await kept.get("channels")) for (const channel of (await pc())?.channels ?? [])
    await follow({ id: channel.id, title: channel.title, uploads: `UU${channel.id.slice(2)}` }); // YouTube names the list of uploads like this
  return kept.get("channels", []);
}

// ---------- what the page asks ----------
const pc = async () => Object.values((await shared.state()).others).find(d => d.name === "PC");
const hasPc = async () => !!await cloud.account() && !!await pc();

async function overview() {
  const state = await shared.state(), account = await cloud.account(), mine = await own();
  const { gone } = await kept.get("queue", { gone: [] });
  const list = new Map(), others = new Map();
  for (const theirs of account ? Object.values(state.others) : []) for (const video of theirs.videos) {
    if (state.removed[video.id] || gone.includes(video.id) || mine.some(v => v.id === video.id && v.status !== "skipped" && v.status !== "ask")) continue;
    const finished = ["ready", "incomplete"].includes(video.status);
    if (finished && !state.subs[video.id]) continue; // its subs are on the way
    if (finished || ["file", "ask", "skipped"].includes(video.status)) {
      if (finished || !list.has(video.id)) list.set(video.id, { ...video, device: theirs.name });
    } else others.set(video.id, { ...video, device: theirs.name });
  }
  const dates = {}; // one device can know the upload date that another one is missing
  for (const video of [...mine, ...Object.values(state.others).flatMap(d => d.videos)]) if (video.published) dates[video.id] = video.published;
  const { gemini, youtube } = await keys();
  // A finished video of another device comes before mine. So does everything else, when mine only asks.
  const stays = v => !["ready", "incomplete"].includes(list.get(v.id)?.status) && (v.status !== "ask" || !list.has(v.id) && !others.has(v.id));
  const here = mine.filter(stays), shown = new Set(here.map(v => v.id));
  const videos = [...here, ...[...list.values()].filter(v => !shown.has(v.id))];
  return {
    mode: "web", videos: videos.map(v => ({ ...v, published: dates[v.id] ?? 0 })).sort((a, b) => (b.added ?? 0) - (a.added ?? 0)), others: [...others.values()].filter(v => !list.has(v.id)), unknown: [],
    trouble: "", paused_until: 0, folder: "", channels: await kept.get("channels") ?? (await pc())?.channels ?? [], ...await countOfAll(),
    style: await kept.get("style", null), lives: currentLives(await kept.get("lives", null)),
    keys: { gemini: !!gemini, youtube: !!youtube }, hasPc: await hasPc(),
    account: { known: cloud.known, email: account?.email ?? "", problem: state.problem, last: state.last / 1000 },
  };
}

async function check(link) {
  const id = making.videoId(link);
  if (!id) throw new Problem("That is not a YouTube video link.");
  const [video] = await videosOf([id]);
  if (!video?.finished || !video.seconds) throw new Problem("I can't use that video. It may be private, live, or deleted.");
  const known = (await overview()).videos.find(v => v.id === id);
  const done = (await kept.names(`piece ${id} `)).length;
  return { id, title: video.title, title_en: video.title_en || known?.title_en || "", seconds: video.seconds, published: video.published, status: known?.status ?? "",
    subs: await subLanguages(video), cost: Math.max(0, making.splitVideo(video.seconds).length - done), ...await countOfAll() };
}

const word = text => String(text ?? "").trim().replace(/\s+/g, " ");
const changePack = how => change("pack", EMPTY_PACK, pack => how(pack ?? EMPTY_PACK));

const actions = {
  check, look,
  async add(link) {
    if (!(await keys()).gemini) throw new Problem("Add your Gemini key in Settings first.");
    const { id, title, title_en, seconds, published, status } = await check(link);
    if (status === "ready") throw new Problem("You already have subs for that video.");
    await shared.tell("back", id);
    if ((await own()).some(v => v.id === id)) await setVideo(id, { status: "waiting", message: "" });
    else await addVideo({ id, title, title_en, seconds, published, status: "waiting", added: now() });
    work();
  },
  async make(id) {
    await setVideo(id, { status: "waiting", message: "" });
    work();
  },
  async add_local(link) {
    if (!await hasPc()) throw new Problem("Local AI needs echoS on your PC. Sign in there with the same account.");
    await shared.tell("back", making.videoId(link));
    await share();
    await shared.askPc("add_local", link);
  },
  file: ({ id }) => actions.add_local(`https://youtu.be/${id}`),
  async skip(id) {
    await setVideo(id, { status: "skipped", message: "You skipped it." });
    if (await hasPc() && (await pc()).videos.some(v => v.id === id)) await shared.askPc("skip", id);
  },
  async remove(id) {
    if ((await own()).find(v => v.id === id)?.status === "working") throw new Problem("Its subs are being made right now. Remove it when they are done.");
    await forget(id);
    await change("seen", [], list => [...new Set([...list, id])]); // or Refresh would bring it back
    await shared.tell("gone", id);
  },
  async watch(name) {
    const found = String(name).match(/UC[\w-]{22}|@[\w.\-]+/)?.[0];
    if (!found) throw new Problem("Write it like @channelname");
    const [item] = await youTube("channels", { part: "snippet,contentDetails", [found.startsWith("@") ? "forHandle" : "id"]: found });
    if (!item) throw new Problem("I can't find that channel. Example: @channelname");
    await channelsHere();
    await follow({ id: item.id, title: item.snippet.title, uploads: item.contentDetails.relatedPlaylists.uploads });
  },
  async unwatch(id) {
    await channelsHere();
    await change("channels", [], list => list.filter(c => c.id !== id));
  },
  async word({ group, ko, en, before }) {
    [ko, en, before] = [ko, en, before].map(word);
    if (!["members", "words"].includes(group) || !ko || ko.length > 80 || en.length > 80) throw new Problem("Write the Korean and the English word. Keep both short.");
    await changePack(pack => {
      let rows = Object.entries(pack[group]);
      if (!en) rows = rows.filter(([k]) => k !== ko);
      else if (before && before !== ko && before in pack[group]) rows = rows.filter(([k]) => k === before || k !== ko).map(([k, v]) => k === before ? [ko, en] : [k, v]);
      else rows = [...rows.filter(([k]) => k !== ko || ko in pack[group]).map(([k, v]) => k === ko ? [ko, en] : [k, v]), ...(ko in pack[group] ? [] : [[ko, en]])];
      return { ...pack, [group]: Object.fromEntries(rows) };
    });
  },
  pack: on => changePack(pack => ({ ...pack, on: !!on })),
  checked: number => changePack(pack => ({ ...pack, waiting: pack.waiting.filter(w => w.id !== number) })),
  sign_in: async form => {
    await cloud.signIn(form);
    await shared.sync(device);
  },
  sign_out: () => cloud.signOut(),
  style: style => change("style", null, () => readStyle(style)),
  /** Your own key. An empty one removes it. */
  async key({ kind, key }) {
    key = key.trim();
    if (key && kind === "youtube") await youTube("videos", { part: "id", id: "jNQXAC9IVRw" }, key);
    if (key && kind === "gemini") {
      const answer = await fetch(`${GOOGLE}/${making.MODEL}`, { headers: { "x-goog-api-key": key } }).catch(() => { throw new Problem("I can't reach Google. Check your internet."); });
      if ([400, 401, 403].includes(answer.status)) throw new Problem("Google did not accept that key. Copy it again.");
      if (!answer.ok) throw new Problem(`Google had a problem (${answer.status}). Try again later.`);
    }
    if (kind === "gemini") { // another key has its own limits
      resting.clear();
      await change("count", {}, () => ({}));
    }
    await change("keys", {}, old => ({ ...old, [kind]: key || undefined }));
  },
};

export const site = {
  mode: "web",
  load: async () => [await overview(), await kept.get("pack") ?? EMPTY_PACK],
  async ask(action, value) {
    try {
      const answer = await actions[action](value);
      share();
      return answer ?? {};
    } catch (problem) {
      if (problem instanceof Problem) throw problem;
      console.error(problem);
      throw new Problem("Something went wrong. Please try again.");
    }
  },
  /** Runs while the tab is open. */
  start(changed) {
    const round = () => { if (!document.hidden || making_now) share().then(lookNow).then(changed); };
    round();
    setInterval(round, 10_000);
    work().then(changed);
    addEventListener("beforeunload", event => { if (making_now) event.preventDefault(); });
    setInterval(async () => { making_now = (await own()).some(v => ["working", "waiting"].includes(v.status)); }, 1000);
  },
};
let making_now = false;

/** For the extension, which makes subs in the same way. */
export const inside = { device, own, addVideo, setVideo, work, share, countOfAll, hasPc, keys, actions };
