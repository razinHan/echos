// The page of echoS. It works in two ways: with the program on your PC (helper.py), or as a website that does everything itself (site.js).
import * as styles from "./style.js";

if (window.top !== window) { // another website shows echoS inside itself, to make you press something here
  document.documentElement.remove();
  throw new Error("echoS does not work inside another website.");
}

const $ = id => document.getElementById(id);
/** h("p.small", { onclick }, child, "text") makes one element. */
function h(what, ...rest) {
  const [tag, ...classes] = what.split(".");
  const made = document.createElement(tag);
  made.className = classes.join(" ");
  const settings = rest[0]?.constructor === Object ? rest.shift() : {};
  for (const [name, value] of Object.entries(settings)) name in made ? made[name] = value : made.setAttribute(name, value);
  made.append(...rest.flat().filter(child => child || child === 0));
  return made;
}
const clock = s => [s / 3600, s / 60 % 60, s % 60].map(Math.floor).filter((n, i) => i || n)
  .map((n, i) => i ? String(n).padStart(2, "0") : n).join(":");
/** With the program on the PC, everything is asked there. */
const program = {
  mode: "pc",
  load: () => Promise.all(["list", "context"].map(name => fetch(`/api/${name}`).then(answer => answer.json()))),
  async ask(action, value) {
    let answer;
    try {
      answer = await fetch(`/api/${action}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Helper": "1" }, body: JSON.stringify({ value }) });
    } catch {
      throw new Error(OFFLINE);
    }
    const data = await answer.json();
    if (!answer.ok) throw new Error(data.problem);
    return data;
  },
  start() {},
};
const home = document.documentElement.dataset.home === "pc" ? program : (await import("./site.js")).site;
const web = home.mode === "web";
const ask = home.ask;
const OFFLINE = "I can't reach echoS. Is it on in the Switchboard?";
let page = "videos";
let list = null, pack = null; // the newest answers from echoS
let drawn = "";               // what is on the page now, so it is only drawn again after a change
let allMembers = false;
let noteTimer;

const english = {
  get on() { return localStorage.getItem("english") !== "no"; },
  set on(value) { localStorage.setItem("english", value ? "yes" : "no"); },
};
// Every way to sort, with the words for both directions. The first direction is the usual one.
const SORTS = {
  published: { name: "Upload date", value: v => v.published || null, ways: ["Newest first", "Oldest first"], down: true },
  made: { name: "Subs made", value: v => v.made || v.added || null, ways: ["Newest first", "Oldest first"], down: true },
  title: { name: "Title", value: v => nameOf(v), ways: ["A to Z", "Z to A"] },
  seconds: { name: "Length", value: v => v.seconds, ways: ["Longest first", "Shortest first"], down: true },
};
const sorting = {
  get by() { const by = localStorage.getItem("sort"); return SORTS[by] ? by : "published"; },
  get turned() { return localStorage.getItem("sort turned") === "yes"; },
  set(by, turned) {
    localStorage.setItem("sort", by);
    localStorage.setItem("sort turned", turned ? "yes" : "no");
    draw(true);
  },
};
function sorted(videos) {
  const { value, down = false } = SORTS[sorting.by], turn = down !== sorting.turned ? -1 : 1;
  return [...videos].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === null || y === null) return (x === null) - (y === null); // unknown dates are always last
    return turn * (typeof x === "string" ? x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" }) : x - y);
  });
}
const day = seconds => new Date(seconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** The date that the list is sorted by. */
const dateOf = video => sorting.by === "made" ? video.made || video.added ? `Subs made ${day(video.made || video.added)}` : "" : video.published ? `Uploaded ${day(video.published)}` : "";

function sortRow() {
  const choose = h("select", { ariaLabel: "Sort by", onchange: event => sorting.set(event.target.value, false) },
    Object.entries(SORTS).map(([id, { name }]) => h("option", { value: id }, name)));
  choose.value = sorting.by;
  choose.dataset.key = "sort";
  const turn = button(`${SORTS[sorting.by].ways[Number(sorting.turned)]} ⇅`, () => sorting.set(sorting.by, !sorting.turned));
  turn.dataset.key = "turn";
  return h("div.row", h("span.small", "Sort by"), choose, turn);
}

const nameOf = video => english.on && video.title_en || video.title;

function note(text) {
  $("note").textContent = text;
  clearTimeout(noteTimer);
  if (text) noteTimer = setTimeout(() => note(""), 8000);
}

/** Does something and shows the newest state. Answers false after a problem. */
async function send(action, value) {
  note("");
  try {
    await ask(action, value);
  } catch (problem) {
    note(problem.message);
    return false;
  }
  await refresh();
  return true;
}

function button(text, run, look = "") {
  const made = h(`button${look && "." + look}`, { type: "button" }, text);
  made.onclick = async () => { made.disabled = true; try { await run(); } finally { made.disabled = false; } };
  return made;
}

// ---------- windows ----------
/** Shows a window. run gets the form, and the window closes unless it answers false. */
function openDialog(title, body, action, run, look = "strong") {
  const wrong = h("p.bad", { role: "alert" });
  const form = h("form.stack", h("h2", title), body, wrong, h("div.row.end",
    h("button.plain", { type: "button", onclick: () => $("dialog").close() }, run ? "Cancel" : "Close"),
    run && h(`button.${look}`, { type: "submit" }, action)));
  form.onsubmit = async event => {
    event.preventDefault();
    const press = form.querySelector("[type=submit]");
    press.disabled = true;
    wrong.textContent = "";
    try {
      if (await run(form.elements, event) !== false) $("dialog").close();
    } catch (problem) {
      wrong.textContent = problem.message;
    } finally {
      press.disabled = false;
    }
  };
  $("dialog").replaceChildren(form);
  $("dialog").showModal();
}
const field = (label, name, more = {}) => h("label", label, h("input", { name, required: true, autocomplete: "off", ...more }));

/** Says what a video costs, and whether it already has English subs, before anything is spent. */
async function makeSubs(link, onlyGemini = false) {
  note("");
  let video;
  try {
    video = await ask("check", link);
  } catch (problem) {
    return note(problem.message);
  }
  if (["waiting", "working"].includes(video.status)) return note("These subs are already on the way.");
  if (video.status === "ready" && !onlyGemini) return note("You already have these subs.");
  const local = !onlyGemini && (!web || list.hasPc);
  const has = video.subs?.some(l => l.startsWith("en"));
  const subs = video.subs === null ? "The uploader added subs, but YouTube does not say in which language."
    : has ? "This video already has English subs." : "It has no English subs yet.";
  openDialog("Make subs?", h("div.stack",
    h("div.beside", picture(video), h("p.title", nameOf(video))),
    h("p", { className: has ? "bad" : "" }, h("b", subs)),
    h("p.small", `Gemini needs about ${video.cost} ${video.cost === 1 ? "request" : "requests"}. Used today: ${video.used} of about ${video.free}.`),
    local && h("p.small", web ? "Local AI on your PC spends nothing, but it needs the video file there." : "Local AI spends nothing, but it needs the video file on this PC."),
    local && video.status !== "file" && h("div.row.end", button("Use local AI", async () => { if (await send("add_local", link)) $("dialog").close(); }))),
    "Use Gemini", () => ask("add", link).then(refresh));
}

function removeVideo(video) {
  openDialog("Remove this video?", h("div.stack", h("p", h("b", nameOf(video))),
    h("p", `Its subs are deleted here and on your other devices.${web ? "" : " Your video file stays."}`)),
    "Remove", () => ask("remove", video.id).then(refresh), "danger");
}

function givePath(video) {
  openDialog("Where is the video file?", h("div.stack", field("Path of the file on this PC", "path", { placeholder: "C:\\Videos\\name.mp4" }),
    h("p.small", "You don't need this for files in the videos folder.")),
    "Start", form => ask("file", { id: video.id, path: form.path.value }).then(refresh));
}

function editWord(group, ko = "", en = "", fix = null) {
  const old = !!ko && !fix;
  const pick = (value, text) => h("label.choice", h("input", { type: "radio", name: "group", value, checked: group === value }), text);
  openDialog(old ? "Change a word" : "Add a word", h("div.stack",
    !old && h("div.row", pick("words", "Word or joke"), pick("members", "Member")),
    field("Korean", "ko", { value: ko, maxLength: 80 }), field("English", "en", { value: en, maxLength: 80 }),
    old ? h("div", button("Remove this word", async () => { if (await send("word", { group, ko, en: "" })) $("dialog").close(); }, "plain.danger"))
      : h("p.small", "Keep only the word itself, not the whole sentence. New videos use it.")),
    "Save", async form => {
      await ask("word", { group: old ? group : form.group.value, ko: form.ko.value, en: form.en.value, before: old ? ko : "" });
      if (fix) await ask("checked", fix.id);
      await refresh();
    });
}

const KEY_PAGES = { gemini: "https://aistudio.google.com/apikey", youtube: "https://console.cloud.google.com/apis/library/youtube.googleapis.com" };

function addKey(kind, name) {
  openDialog(`Your ${name}`, h("div.stack",
    h("p.small", kind === "gemini" ? "Gemini makes the subs. The key is free." : "Used to read a video's length and to find new videos. The key is free."),
    h("p", h("a", { href: KEY_PAGES[kind], target: "_blank", rel: "noopener" }, "Get a free key")),
    field("Key", "key", { type: "password" }), h("p.small", "It stays in this browser and only goes to Google."),
    list.keys[kind] && h("div", button("Remove this key", async () => { if (await send("key", { kind, key: "" })) $("dialog").close(); }, "plain.danger"))),
    "Save", form => ask("key", { kind, key: form.key.value }).then(refresh));
}

function signIn() {
  openDialog("Share with your devices", h("div.stack",
    ...list.account.known ? [] : [h("p.small", "Use the address and the publishable key of your Supabase project, and the login that you made there."),
      field("Project address", "url", { placeholder: "https://….supabase.co" }), field("Publishable key", "key", { placeholder: "sb_publishable_…" })],
    field("Email", "email", { type: "email", autocomplete: "username" }), field("Password", "password", { type: "password", autocomplete: "current-password" })),
    "Sign in", form => ask("sign_in", { url: form.url?.value, key: form.key?.value, email: form.email.value, password: form.password.value }).then(refresh));
}

// ---------- videos ----------
function picture(video, watch) {
  const link = `https://www.youtube.com/watch?v=${video.id}`;
  const inside = [h("img", { src: `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg`, alt: "", loading: "lazy" }), video.seconds > 0 && h("b", clock(video.seconds))].filter(Boolean);
  return watch ? h("a.picture", { href: link, target: "_blank", ariaLabel: `Watch ${nameOf(video)} on YouTube` }, inside)
    : h("div.picture", inside);
}

function menu(video) {
  const link = `https://www.youtube.com/watch?v=${video.id}`;
  const choices = [];
  const local = !web || list.hasPc;
  if (local && ["ready", "incomplete"].includes(video.status)) choices.push(["Redo with local AI", () => send("file", { id: video.id })]);
  if (local && ["failed", "ask"].includes(video.status)) choices.push(["Use local AI", () => send("file", { id: video.id })]);
  if (!web && video.status === "file") choices.push(["Give a path", () => givePath(video)]);
  choices.push(["Open in YouTube", () => window.open(link)]);
  if (video.status !== "working") choices.push(["Remove video", () => removeVideo(video)]);
  const box = h("div", { hidden: true }, choices.map(([text, run]) =>
    h(`button${text.startsWith("Remove") ? ".danger" : ""}`, { type: "button", onclick: () => { box.hidden = true; run(); } }, text)));
  const dots = h("button", { type: "button", ariaLabel: `More for ${nameOf(video)}`, onclick: event => {
    event.stopPropagation();
    const was = box.hidden;
    closeMenus();
    box.hidden = !was;
  } }, "⋮");
  return h("div.menu", dots, box);
}
const closeMenus = () => document.querySelectorAll(".menu > div").forEach(box => { box.hidden = true; });
document.addEventListener("click", closeMenus);

function busyCard(video, other = "") {
  const local = video.maker === "local";
  const states = { working: other ? other === "Browser" ? "Making subs in your browser" : `Making subs on your ${other === "PC" ? other : other.toLowerCase()}` : local ? "Local AI is making subs" : "Making subs",
    waiting: "Waiting", paused: "Paused", failed: "Did not work", ask: "New" };
  let message = video.message;
  if (!other && video.status === "paused" && list.paused_until * 1000 > Date.now())
    message += ` Next try at ${new Date(list.paused_until * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
  return h("div.card.stack",
    h("div.row", h(`span.state.grow${video.status === "failed" ? ".bad" : ""}`, states[video.status]),
      h("span.small", local && video.total ? `Step ${video.done + 1} of ${video.total}` : video.total ? `${video.done} of ${video.total} parts` : clock(video.seconds))),
    h("div.beside", h("p.title.grow", nameOf(video)), !other && video.status !== "working" && menu(video)),
    video.total > 0 && h("div.parts", Array.from({ length: video.total }, (_, i) => h(`i${i < video.done ? ".done" : ""}`))),
    message && h("p.small", message),
    !other && h("div.row.end", video.ready_until > 0 && h("span.small.grow", `Ready up to ${clock(video.ready_until)}`),
      ["paused", "failed"].includes(video.status) && button("Try now", () => send("make", video.id)),
      video.ready_until > 0 && button("Start watching", () => { window.open(`https://www.youtube.com/watch?v=${video.id}`); })));
}

const newCard = video => h("div.card.stack",
  h("div.beside", picture(video), h("p.title.grow", nameOf(video)), menu(video)),
  video.status === "file" && h("p.small", "Prepare the file? ", h("b.state", "Yes")), video.message && h("p.small", video.message),
  h("div.row.end", button("Skip", () => send("skip", video.id), "plain"), button(video.status === "file" ? "Use Gemini" : "Make subs", () => makeSubs(`https://youtu.be/${video.id}`, video.status === "file"))));

const readyCard = video => h("div.stack", picture(video, true),
  h("div.beside", h("div.grow", h("p.title", nameOf(video)), h("p.small", dateOf(video)), h("p.small", video.status === "incomplete" ? "Some parts are missing" : video.device && !video.message.startsWith("Made on") ? `From your ${video.device === "Browser" ? "browser" : video.device === "PC" ? "PC" : "phone"}` : video.message || "Ready")), menu(video)),
  video.status === "incomplete" && !video.device && button("Try missing parts", () => send("make", video.id)));

const section = (title, about, ...inside) => h("section.section", h("div", h("h2", title), about && h("p.small", about)), ...inside);

function videosPage() {
  const by = (...states) => sorted(list.videos.filter(v => states.includes(v.status)));
  const busy = by("working", "waiting", "paused", "failed"), fresh = by("ask"), missing = by("file"), ready = by("ready", "incomplete"), skipped = by("skipped");
  return [
    h("div.top", h("h1", "Videos"), button("Refresh", async () => {
      try { const { new: count, asked } = await ask("look", true); note(asked ? "I asked your PC to look. New videos appear when it is on." : count ? `${count} new ${count === 1 ? "video" : "videos"}.` : "No new videos."); await refresh(); } catch (problem) { note(problem.message); }
    }, "plain"), button("Add a link", () => openDialog("Add a link", field("YouTube link", "link"), "Check", form => {
      const link = form.link.value;
      setTimeout(() => makeSubs(link)); // this window has to close first
    }), "strong")),
    list.trouble && h("p.bad", list.trouble),
    busy.map(video => busyCard(video)), list.others.map(video => busyCard(video, video.device)),
    list.unknown.length > 0 && section("Files I can't use", "", h("div.card.list", list.unknown.map(file => h("div", h("div", h("b", file.name), h("p.small", file.why)))))),
    !document.documentElement.dataset.echosExtension && ready.length > 0 && h("div.card", h("b", "Subs on YouTube need the echoS extension"), h("p.small", "Without it, a video opens on YouTube without subs.")),
    list.videos.length > 1 && sortRow(),
    fresh.length > 0 && section("New videos. Make subs?", "", fresh.map(newCard)),
    missing.length > 0 && section("No video file yet", `Put the file in the videos folder${web ? " on your PC" : ""}. Then local AI starts by itself.`, missing.map(newCard)),
    section("Ready", "", ready.length ? h("div.grid", ready.map(readyCard)) : h("p.small", "No subs yet. Press Add a link to begin.")),
    skipped.length > 0 && section("Skipped", "", h("div.card.list", skipped.map(video => h("div", h("div", h("p.title", nameOf(video)), h("p.small", video.message)),
      h("span.own.row", button("Make subs", () => makeSubs(`https://youtu.be/${video.id}`), "plain"), menu(video)))))),
  ];
}

// ---------- live ----------
const when = seconds => {
  const date = new Date(seconds * 1000), time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? `Today, ${time}` : `${date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
};
const openVideo = id => window.open(`https://www.youtube.com/watch?v=${id}`);
const liveCard = live => h("div.card.stack",
  h("div.beside", picture(live, true), h("div.grow", live.live && h("span.onair", "LIVE"), h("p.title", nameOf(live)), h("p.small", live.live ? live.channel : `${live.channel} · ${when(live.starts)}`))),
  live.live && h("div.row.end", button("Watch", () => openVideo(live.id), "strong")));

function livePage() {
  const lives = list.lives ?? [], on = lives.filter(l => l.live), soon = lives.filter(l => !l.live);
  return [
    h("div.top", h("h1", "Live"), button("Refresh", async () => {
      try { const { asked } = await ask("look", true); await refresh(); note(asked ? "I asked your PC to look." : list.lives?.some(l => l.live) ? "" : "Nobody is live right now."); } catch (problem) { note(problem.message); }
    }, "plain"), button("Open a link", () => openDialog("Open a live", field("YouTube link", "link"), "Open", async form => {
      const id = form.link.value.match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([\w-]{11})/)?.[1];
      if (!id) throw new Error("That is not a YouTube video link.");
      openVideo(id);
    }), "strong")),
    !document.documentElement.dataset.echosExtension && h("div.card", h("b", "Live subs need the echoS extension"), h("p.small", "It translates while you watch on YouTube.")),
    section("Live now", "", on.length ? on.map(liveCard) : h("p.small", "Nobody is live on your channels.")),
    soon.length > 0 && section("Coming up", "", soon.map(liveCard)),
    section("How it works", "", h("p.small", "Open a live, press the echoS button on the video, then Start. It works on every YouTube video, also on channels that you don't follow.")),
  ];
}

// ---------- context ----------
function contextPage() {
  const words = group => Object.entries(pack[group]);
  const table = (group, rows) => rows.length ? h("div.card.list", rows.map(([ko, en]) =>
    h("button", { type: "button", onclick: () => editWord(group, ko, en) }, h("span", ko), h("b", en)))) : h("p.small", "Nothing here yet.");
  const members = words("members");
  return [
    h("div.top", h("h1", "Context"), button("Add a word", () => editWord("words"), "strong")),
    h("div.card.row", h("div.grow", h("b", pack.name), h("p.small", pack.on ? "Used for all new subs" : "Off. New subs don't know these words")),
      h("input.switch", { type: "checkbox", role: "switch", ariaLabel: `Use ${pack.name}`, checked: pack.on, onchange: event => send("pack", event.target.checked) })),
    pack.waiting.length > 0 && section("Waiting for your check", "", [...pack.waiting].reverse().map(fix => h("div.card.stack",
      fix.ko && h("p.small", fix.ko), h("p", fix.old), h("p", h("b", `→ ${fix.new}`)),
      h("div.row.end", button("Nothing to keep", () => send("checked", fix.id), "plain"), button("Keep a word", () => editWord("words", fix.ko, fix.new, fix)))))),
    h("section.section", h("div.row", h("h2.grow", "Members"),
      members.length > 6 && button(allMembers ? "Show fewer" : `See all ${members.length}`, () => { allMembers = !allMembers; draw(true); }, "plain")),
      table("members", allMembers ? members : members.slice(0, 6))),
    section("Nicknames, jokes and words", "", table("words", words("words"))),
  ];
}

// ---------- settings ----------
function settingsPage() {
  const account = list.account;
  const last = account?.last ? new Date(account.last * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const line = (name, value, ...more) => h("div", h("span", name), h("span.own.small", value), ...more);
  return [
    h("div.top", h("h1", "Settings")),
    section("Share with your devices", "Subs, fixes and words are the same on all your devices, and nothing is made twice.",
      h("div.card.stack",
        account?.email ? h("p", h("b", account.email)) : h("p", web ? "Not signed in. This browser works alone." : "Not signed in. This PC works alone."),
        account?.problem ? h("p.bad", account.problem) : account?.email && h("p.small", last ? `Shared at ${last}` : "Sharing now"),
        h("div.row.end", account?.email ? button("Sign out", () => send("sign_out", true), "plain") : button("Sign in", signIn, "strong")))),
    section("Making subs", "", h("div.card.list",
      line("Gemini requests today", `${list.used} of ${list.sure ? "" : "about "}${list.free}`),
      web ? [["gemini", "Gemini key"], ["youtube", "YouTube key"]].map(([kind, name]) => h("div", h("span", name), h("span.own.small", list.keys[kind] ? "Saved in this browser" : "Not added"),
        h("span.own", button(list.keys[kind] ? "Change" : "Add", () => addKey(kind, name), "plain"))))
        : h("div", h("div", "Videos folder for local AI", h("p.small", list.folder))))),
    section("Channels", "New uploads of these channels appear by themselves.", h("div.card.list",
      list.channels.map(channel => h("div", h("span", channel.title), h("span.own", button("Remove", () => send("unwatch", channel.id), "plain")))),
      h("div", h("span.small", list.channels.length ? "" : "You follow no channels yet."), h("span.own", button("Follow a channel", () => openDialog("Follow a channel",
        field("Channel", "name", { placeholder: "@channelname" }), "Follow", form => ask("watch", form.name.value).then(refresh))))))),
    section("Look", "The same on all your devices.", h("div.card.list",
      h("div", h("div", "Subtitle style", h("p.small", "Colors, fonts and backgrounds")), h("span.own", button("Change", () => { location.hash = "style"; }, "plain"))),
      h("div", h("div.stack",
        choices("App color", styles.THEMES.map(t => swatch(t.name, style().theme === t.id, `linear-gradient(135deg, ${t.day.main} 50%, ${t.night.main} 50%)`,
          () => setStyle({ theme: t.id }))), "swatches"),
        choices("Day or night", styles.MODES.map(m => chip(m.name, style().mode === m.id, () => setStyle({ mode: m.id })))))))),
    section("Videos", "", h("div.card.list", h("div", h("div", "English titles", h("p.small", "Off: titles stay as the uploader wrote them")),
      h("input.switch", { type: "checkbox", role: "switch", ariaLabel: "English titles", checked: english.on, onchange: event => { english.on = event.target.checked; draw(true); } })))),
  ];
}

// ---------- how the subs and the app look ----------
let changing = null; // a style that is being saved, so an older answer can't bring the old one back
let kind = "spoken"; // which of the two kinds of text you are changing
const style = () => styles.readStyle(changing ?? list?.style);

async function setStyle(changes) {
  const mine = changing = { ...style(), ...changes };
  dressPage();
  draw(true);
  await send("style", mine);
  if (changing === mine) changing = null;
}

const darkDevice = matchMedia("(prefers-color-scheme: dark)");
darkDevice.onchange = () => dressPage();
/** Colors the page, and tells the extension in this browser how its subs should look. */
function dressPage() {
  const now = style(), root = document.documentElement;
  const night = now.mode === "night" || now.mode === "auto" && darkDevice.matches;
  const paint = styles.THEMES.find(theme => theme.id === now.theme)[night ? "night" : "day"];
  for (const [name, color] of Object.entries(paint)) root.style.setProperty(`--${name.replace("onMain", "on-main")}`, color);
  root.style.setProperty("--bad", night ? "#ff9a91" : "#b3261e");
  root.style.colorScheme = night ? "dark" : "light";
  root.dataset.echosStyle = JSON.stringify(now);
}

const choices = (label, buttons, look = "chips") => h("div.stack", h("h3", label), h(`div.${look}`, { role: "group", ariaLabel: label }, buttons));
const chip = (name, chosen, run, ...inside) => {
  const made = h("button.chip", { type: "button", onclick: run }, ...(inside.length ? inside : [name]));
  made.setAttribute("aria-pressed", chosen);
  made.dataset.key = `${name}`;
  return made;
};
const swatch = (name, chosen, color, run) => {
  const made = h("button.swatch", { type: "button", title: name, ariaLabel: name, onclick: run });
  made.style.background = color;
  made.setAttribute("aria-pressed", chosen);
  made.dataset.key = `color ${name}`;
  return made;
};
function sample(look, text) {
  const made = h("span.sub", text);
  styles.dress(made, look);
  return made;
}

function stylePage() {
  const now = style(), look = now[kind];
  const set = changes => setStyle({ [kind]: { ...look, ...changes } });
  const pick = (name, items) => items.map(item => chip(item.name, look[name] === item.id, () => set({ [name]: item.id })));
  const speech = h("div.lane.lane-bottom", sample(now.spoken, "Acting isn't that hard~"));
  speech.style.bottom = `${styles.usualPlaces(now.spoken).bottom * 100}%`;
  return [
    h("div.top", h("button.plain.back", { type: "button", onclick: () => { location.hash = "settings"; } }, "‹ Settings")),
    h("h1", "Subtitle style"),
    h("div.preview", { ariaLabel: "Example" },
      h("div.printed-korean", "연기하는 거 어렵지 않아요~"),
      h("div.lane.lane-top", sample(now.printed, "Meanwhile, on set")), speech),
    choices("Ready-made", styles.LOOKS.map(ready => chip(ready.name, styles.sameStyle({ ...now, spoken: ready.spoken, printed: ready.printed }, now),
      () => setStyle({ spoken: ready.spoken, printed: ready.printed })))),
    h("div.tabs", { role: "group", ariaLabel: "What to change" }, [["spoken", "Spoken words"], ["printed", "Text in the video"]].map(([id, name]) =>
      chip(name, kind === id, () => { kind = id; draw(true); }))),
    h("div.card.stack.wide",
      choices("Color", styles.COLORS.map(c => swatch(c.name, look.color === c.id, c.hex, () => set({ color: c.id }))), "swatches"),
      choices("Font", styles.FONTS.map(font => {
        const name = h("span", font.name);
        name.style.fontFamily = styles.lineCss({ ...look, font: font.id })["font-family"];
        name.style.fontWeight = font.weight;
        return chip(font.name, look.font === font.id, () => set({ font: font.id }), name);
      })),
      choices("Outline", pick("outline", styles.OUTLINES)),
      choices("Background", styles.BACKS.map(b => swatch(`${b.name} background`, look.back === b.id, b.hex, () => set({ back: b.id, opacity: look.opacity || 75 }))), "swatches"),
      choices("Background strength", styles.OPACITIES.map(o => chip(o ? `${o}%` : "Off", look.opacity === o, () => set({ opacity: o }))))),
    h("p.small", "The same on all your devices. For the size and the place, click the echoS icon at the top right of your browser. You can also drag the lines on YouTube."),
  ];
}

// ---------- drawing ----------
const PAGES = { videos: videosPage, live: livePage, context: contextPage, settings: settingsPage, style: stylePage };

function draw(always = false) {
  if (!list || !pack) return;
  dressPage();
  const now = page + JSON.stringify(page === "context" ? pack : list);
  if (!always && now === drawn) return;
  drawn = now;
  $("page").className = `page ${page === "videos" ? "" : "narrow"}`;
  const focus = document.activeElement?.dataset?.key;
  $("page").replaceChildren(...PAGES[page]().flat().filter(Boolean));
  if (focus) [...$("page").querySelectorAll("[data-key]")].find(b => b.dataset.key === focus)?.focus({ preventScroll: true });
  document.querySelectorAll("nav button").forEach(b => b.dataset.page === (page === "style" ? "settings" : page) ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
}

async function refresh() {
  if (document.hidden) return;
  try {
    [list, pack] = await home.load();
  } catch (problem) {
    if (web) return console.error(problem);
    if (!list) $("page").replaceChildren(h("h1", "echoS"), h("p", OFFLINE));
    else note(OFFLINE);
    return;
  }
  if (!document.querySelector(".menu > div:not([hidden])")) draw(); // an open menu would close
}

function showPage() {
  const name = location.hash.slice(1);
  page = PAGES[name] ? name : "videos";
  draw();
  refresh();
}

document.querySelectorAll("nav button").forEach(b => { b.onclick = () => { location.hash = b.dataset.page; }; });
window.onhashchange = () => { showPage(); scrollTo(0, 0); };
document.onvisibilitychange = refresh;
home.start(refresh);
setInterval(refresh, web ? 2000 : 5000);
showPage();
