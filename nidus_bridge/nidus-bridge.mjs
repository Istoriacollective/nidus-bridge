// Nidus bridge: runs in the house next to Home Assistant and calls out to Nidus. Nothing calls in.
// Rehearsed against Home Assistant 2026.2 (see docs/bridge.md). Needs Node 22 or newer and no packages.
//
// It runs two ways:
//  - As a Home Assistant add-on (nidus_bridge): Home Assistant hands it a token, and the Nidus key comes from the add-on's settings.
//  - On any always-on computer in the house: set HA_URL, HA_TOKEN and NIDUS_KEY.
import { existsSync, readFileSync } from "node:fs";

const options = existsSync("/data/options.json") ? JSON.parse(readFileSync("/data/options.json", "utf8")) : {};
const supervisor = process.env.SUPERVISOR_TOKEN;
const HA_URL = (process.env.HA_URL ?? (supervisor ? "http://supervisor/core" : "")).replace(/\/$/, "");
const HA_TOKEN = process.env.HA_TOKEN ?? supervisor ?? "";
const HA_WS = HA_URL.replace(/^http/, "ws") + (supervisor && !process.env.HA_URL ? "/websocket" : "/api/websocket");
// The Nidus address and its publishable key are public by design. The bridge key is the secret.
const NIDUS_URL = (process.env.SUPABASE_URL ?? options.nidus_url ?? "https://ypdqsuiccqudoghcijwm.supabase.co").replace(/\/$/, "");
const NIDUS_PUBLIC = process.env.SUPABASE_PUBLISHABLE_KEY ?? options.nidus_publishable_key ?? "sb_publishable_FeThMkDhY5pO75u87Yz-4A_ckhMyl56";
const NIDUS_KEY = process.env.NIDUS_KEY ?? options.nidus_key ?? "";
// Cameras and the doorbell are reported unless this is switched off (add-on option "cameras", or NIDUS_CAMERAS=0).
const camerasOn = () => (process.env.NIDUS_CAMERAS ? process.env.NIDUS_CAMERAS !== "0" : options.cameras !== false);
if (!HA_URL || !HA_TOKEN) throw new Error("Set HA_URL and HA_TOKEN (or run as the Home Assistant add-on).");
if (!NIDUS_KEY) throw new Error("Set NIDUS_KEY: the Home bridge key from Nidus, Settings, People.");

// Say each problem once, and say when it is over, so the log reads as a story and not a wall of repeats.
let saying = "";
const say = (line) => { if (line !== saying) { console.log(`${new Date().toISOString()} ${line}`); saying = line; } };

class HaError extends Error {}
const ha = async (path, body) => {
  let res;
  try {
    res = await fetch(`${HA_URL}/api/${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${HA_TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  } catch {
    throw new HaError(`Home Assistant cannot be reached at ${HA_URL}.`);
  }
  if (res.status === 401) throw new HaError("Home Assistant refused the token. Make a new long-lived access token and restart the bridge.");
  if (!res.ok) throw new HaError(`Home Assistant answered ${res.status} to ${path}.`);
  return res.json();
};
const nidus = async (fn, args = {}) => {
  let res;
  try {
    res = await fetch(`${NIDUS_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: NIDUS_PUBLIC, authorization: `Bearer ${NIDUS_PUBLIC}`, "content-type": "application/json" }, body: JSON.stringify({ p_token: NIDUS_KEY, ...args }), signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error("Nidus cannot be reached. Check the internet connection.");
  }
  const text = await res.text();
  if (text.includes("NIDUS_AUTH")) throw new Error("Nidus refused the bridge key. Issue a new one in Nidus (Settings, People, Home bridge) and restart the bridge.");
  if (!res.ok) throw new Error(`Nidus ${fn}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
};

// ---------------------------------------------------------------- what Home Assistant knows about its devices
// The plain state list does not say which room a thing is in, which entities belong to one physical device,
// or which are settings toggles. The registries do, and they are only offered over the websocket.
let registry = { entities: new Map(), devices: new Map(), areas: new Map() };
let registryAt = 0;
let registryLoaded = false;
let strangers = new Set();
function readRegistry() {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === "undefined") return reject(new Error("no WebSocket in this Node"));
    const ws = new WebSocket(HA_WS), got = {};
    const timer = setTimeout(() => { ws.close(); reject(new Error("registry timed out")); }, 15000);
    const types = { 1: "config/entity_registry/list", 2: "config/device_registry/list", 3: "config/area_registry/list" };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("websocket failed")); };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: HA_TOKEN }));
      else if (d.type === "auth_invalid") { clearTimeout(timer); ws.close(); reject(new Error("token refused")); }
      else if (d.type === "auth_ok") for (const [id, type] of Object.entries(types)) ws.send(JSON.stringify({ id: Number(id), type }));
      else if (d.type === "result" && types[d.id]) {
        if (!d.success) { clearTimeout(timer); ws.close(); return reject(new Error(`${types[d.id]} failed`)); }
        got[d.id] = d.result;
        if (got[1] && got[2] && got[3]) {
          clearTimeout(timer); ws.close();
          resolve({ entities: new Map(got[1].map((e) => [e.entity_id, e])), devices: new Map(got[2].map((x) => [x.id, x])), areas: new Map(got[3].map((a) => [a.area_id, a.name])) });
        }
      }
    };
  });
}

// ---------------------------------------------------------------- Home Assistant -> Nidus
const num = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);
const GONE = new Set(["unavailable", "unknown"]);

const words = (v, max = 120) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/**
 * A speaker: what it is playing, how loud, and which other speakers it is playing along with. `self` is its own
 * Home Assistant id, so the apps can tell who is in a group; a group lists its leader first and is empty for a
 * speaker playing alone. A cover picture is passed on only when it is an ordinary public web address: Home
 * Assistant's own picture link carries an access token and is never read.
 */
function speaker(e, a) {
  const members = Array.isArray(a.group_members) ? a.group_members.filter((m) => typeof m === "string" && m.startsWith("media_player.")) : [];
  const title = words(a.media_title), artist = words(a.media_artist);
  const own = typeof a.entity_picture === "string" && /^https:\/\//.test(a.entity_picture) && a.entity_picture.length < 400 ? a.entity_picture : null;
  return {
    playing: e.state === "playing", volume: num((a.volume_level ?? 0) * 100), muted: a.is_volume_muted === true,
    title, artist, album: words(a.media_album_name), art: title ? own ?? coverFor(artist, title) : null,
    source: words(a.source, 60), sources: Array.isArray(a.source_list) ? a.source_list.filter((x) => typeof x === "string").slice(0, 12) : [],
    self: e.entity_id, group: members.length > 1 ? members.slice(0, 32) : [],
  };
}

// Cover pictures. A speaker in Home Assistant rarely gives a public picture address, so the song is looked up by
// artist and title in Apple's public music catalogue, which answers with one. Each song is asked about once; a miss
// is remembered too. Turn it off with the add-on's "covers" option, and nothing leaves the house for this.
const covers = new Map();
const coversOn = () => (process.env.NIDUS_COVERS ? process.env.NIDUS_COVERS !== "0" : options.covers !== false);
function coverFor(artist, title) {
  if (!artist || !title || !coversOn()) return null;
  const key = `${artist}\n${title}`.toLowerCase();
  if (covers.has(key)) return covers.get(key);
  covers.set(key, null);
  if (covers.size > 400) covers.delete(covers.keys().next().value);
  fetch(`https://itunes.apple.com/search?${new URLSearchParams({ term: `${artist} ${title}`, entity: "song", limit: "1" })}`, { signal: AbortSignal.timeout(6000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      const url = j?.results?.[0]?.artworkUrl100;
      if (typeof url === "string" && url.startsWith("https://")) covers.set(key, url.replace("100x100", "300x300"));
    })
    .catch(() => {});
  return null;
}

/** One Home Assistant entity as a Nidus kind and state, or null when Nidus has no use for it. */
function reading(e) {
  const [domain] = e.entity_id.split(".");
  const a = e.attributes ?? {}, cls = a.device_class, on = e.state === "on";
  if (domain === "climate") {
    const range = a.temperature == null && a.target_temp_low != null;
    const mode = a.preset_mode === "eco" ? "eco" : e.state === "heat_cool" || e.state === "auto" ? "auto" : e.state;
    // target_high is sent as null outside a range so an old one is not left behind.
    return { kind: "thermostat", state: { temp: num(a.current_temperature), target: num(range ? a.target_temp_low : a.temperature), target_high: range ? num(a.target_temp_high) ?? null : null, mode, action: typeof a.hvac_action === "string" ? a.hvac_action : null, humidity: num(a.current_humidity) } };
  }
  if (domain === "media_player") return cls === "tv" ? { kind: "tv", state: { on: !["off", "standby"].includes(e.state) } } : { kind: "speaker", state: speaker(e, a) };
  if (domain === "switch" || domain === "light") return { kind: "plug", state: { on } };
  // While the bolt is moving the last settled state stands.
  if (domain === "lock") return { kind: "lock", state: ["locking", "unlocking"].includes(e.state) ? {} : { locked: e.state === "locked", jammed: e.state === "jammed" } };
  if (domain === "cover" && cls === "garage") return { kind: "garage", state: { open: e.state !== "closed" } };
  if (domain === "binary_sensor" && cls === "moisture") return { kind: "leak", state: { wet: on } };
  if (domain === "binary_sensor" && ["door", "window", "garage_door", "opening"].includes(cls)) return { kind: "door", state: { open: on } };
  if (domain === "binary_sensor" && ["occupancy", "presence", "motion"].includes(cls)) return { kind: "presence", state: { occupied: on } };
  // A camera is a status tile only. Its stream address, picture and access token stay in Home Assistant: no attribute is read here.
  // What "online" means for a camera is narrow: Home Assistant has an entity for it and that entity is not "unavailable".
  // Home Assistant's own "streaming" and "idle" are not passed on, because neither shows that live video would actually
  // play. Nothing here opens a stream, so whether video works is sent as "unknown".
  if (domain === "camera") return camerasOn() ? { kind: "camera", state: { video: "unknown" } } : null;
  // An air monitor (Airthings and the like) reports each measure as its own sensor. Radon has no class of its own in
  // Home Assistant, so it is known by its unit, and is always passed on in pCi/L (1 pCi/L is 37 Bq/m³).
  if (domain === "sensor") {
    const unit = String(a.unit_of_measurement ?? ""), v = num(e.state);
    if (cls === "carbon_dioxide") return { kind: "air", state: { co2: v } };
    if (cls === "pm25") return { kind: "air", state: { pm25: v } };
    if (cls === "pm1") return { kind: "air", state: { pm1: v } };
    if (cls === "volatile_organic_compounds" || cls === "volatile_organic_compounds_parts") return { kind: "air", state: { voc: v } };
    if (/^Bq\/m/.test(unit)) return { kind: "air", state: { radon: v === null ? null : Math.round((v / 37) * 10) / 10 } };
    if (/^pCi\/L/i.test(unit)) return { kind: "air", state: { radon: v } };
  }
  if (domain === "sensor" && cls === "humidity") return { kind: "climate", state: { humidity: num(e.state) } };
  if (domain === "sensor" && cls === "temperature") return { kind: "climate", state: { temp: num(e.state) } };
  return null;
}

/** Every Nidus device the house has right now. */
export function toDevices(states, reg = registry) {
  const info = (id) => reg.entities.get(id) ?? {};
  const areaOf = (id) => { const r = info(id), d = reg.devices.get(r.device_id); return reg.areas.get(r.area_id ?? d?.area_id) ?? undefined; };
  const deviceName = (id) => { const d = reg.devices.get(info(id).device_id); return d?.name_by_user ?? d?.name; };

  // Battery levels belong to the physical device, whichever of its entities Nidus shows.
  const battery = new Map();
  for (const e of states) {
    const dev = info(e.entity_id).device_id, level = e.attributes?.device_class === "battery" ? num(e.state) : num(e.attributes?.battery_level);
    if (level !== undefined) battery.set(dev ?? e.entity_id, level);
  }

  // A doorbell's button is an "event" entity whose state is the time of the last press. It folds into that doorbell's camera.
  const rings = new Map();
  for (const e of states) {
    if (!e.entity_id.startsWith("event.") || e.attributes?.device_class !== "doorbell") continue;
    const dev = info(e.entity_id).device_id, at = Date.parse(e.state);
    if (dev && !info(e.entity_id).hidden_by) rings.set(dev, Number.isFinite(at) ? new Date(at).toISOString() : null);
  }

  // Wi-Fi control comes from Home Assistant's UniFi Network integration. For each laptop or tablet chosen there under
  // "Network access controlled clients" it makes a switch: on means the device is allowed on the network, off means
  // UniFi is blocking it. Only those chosen devices are reported; nothing else on the network is listed.
  // Whether the device is on Wi-Fi right now is a separate fact, read from UniFi's tracker for the same device when
  // there is one, and sent as null when there is not. The device's hardware address is never sent.
  const isWifiSwitch = (id) => id.startsWith("switch.") && info(id).platform === "unifi" && String(info(id).unique_id ?? "").startsWith("block-");
  const seenOnWifi = new Map();
  for (const e of states) {
    const r = info(e.entity_id);
    if (e.entity_id.startsWith("device_tracker.") && r.platform === "unifi" && r.device_id && !GONE.has(e.state)) seenOnWifi.set(r.device_id, e.state === "home");
  }

  const out = new Map(), main = new Map(), cams = new Map();
  const sensors = [], airs = [];
  for (const e of states) {
    const r = info(e.entity_id);
    // Settings toggles and diagnostics (a speaker's "crossfade" switch, a router port) are not things in a room.
    const wifi = isWifiSwitch(e.entity_id);
    if ((r.entity_category && !wifi) || r.hidden_by) continue;
    const read = wifi ? { kind: "network_client", state: { paused: e.state === "off", connected: seenOnWifi.get(r.device_id) ?? null } } : reading(e);
    if (!read) continue;
    const gone = GONE.has(e.state);
    // UniFi calls its switch "<device> Blocked" though on means allowed. Nidus shows the device's own name.
    const wifiName = wifi ? deviceName(e.entity_id) ?? String(e.attributes?.friendly_name ?? e.entity_id).replace(/\s+Blocked$/i, "") : null;
    const device = { external_id: e.entity_id, name: wifiName ?? e.attributes?.friendly_name ?? e.entity_id, kind: read.kind, online: !gone, state: gone ? {} : read.state, area: areaOf(e.entity_id) };
    const level = battery.get(r.device_id ?? e.entity_id);
    if (!gone && level !== undefined) device.state.battery = level;
    if (read.kind === "air") { airs.push({ e, r, device }); continue; }
    if (read.kind === "climate") { sensors.push({ e, r, device }); continue; }
    out.set(device.external_id, device);
    if (read.kind === "camera" && r.device_id && !cams.has(r.device_id)) cams.set(r.device_id, device);
    if (r.device_id && (read.kind === "thermostat" || read.kind === "presence") && !main.has(r.device_id)) main.set(r.device_id, device);
  }
  // The measures of one air monitor become one device, and its temperature and humidity join it below.
  for (const { e, r, device } of airs) {
    const id = r.device_id ? `device:${r.device_id}:air` : device.external_id, have = out.get(id);
    if (have) { for (const [k, v] of Object.entries(device.state)) if (have.state[k] === undefined || have.state[k] === null) have.state[k] = v; have.online = have.online || device.online; }
    else {
      const made = { ...device, external_id: id, name: deviceName(e.entity_id) ?? device.name };
      out.set(id, made);
      if (r.device_id && !main.has(r.device_id)) main.set(r.device_id, made);
    }
  }
  // A temperature or humidity reading joins the thermostat or presence sensor it is part of. Two readings
  // from one standalone sensor become one device. A reading with no device stands on its own.
  for (const { e, r, device } of sensors) {
    const host = r.device_id && main.get(r.device_id);
    if (host) { if (device.online) for (const [k, v] of Object.entries(device.state)) if (host.state[k] === undefined) host.state[k] = v; continue; }
    if (!r.device_id) { out.set(device.external_id, device); continue; }
    const id = `device:${r.device_id}:climate`, have = out.get(id);
    if (have) { Object.assign(have.state, device.state); have.online = have.online || device.online; }
    else out.set(id, { ...device, external_id: id, name: deviceName(e.entity_id) ?? device.name });
  }
  for (const [dev, at] of rings) {
    const cam = cams.get(dev);
    if (!cam) continue;
    cam.state.doorbell = true;
    if (at) cam.state.rang_at = at;
  }
  const list = [...out.values()].sort((a, b) => a.external_id.localeCompare(b.external_id));
  // Sonos favorites are the household's, not one speaker's. They ride on the first speaker so they are sent once.
  const favs = states.find((e) => e.entity_id === "sensor.sonos_favorites")?.attributes?.items;
  const first = list.find((d) => d.kind === "speaker" && d.online);
  if (first && favs && typeof favs === "object") {
    first.state.favorites = Object.entries(favs).filter(([id, title]) => typeof title === "string" && id.length < 80).slice(0, 40).map(([id, title]) => ({ id, title: title.slice(0, 80) }));
  }
  return list;
}

// ---------------------------------------------------------------- Nidus -> Home Assistant
/** Carry out one Nidus command in Home Assistant. Throws with a sentence a person can read. */
export async function run(c, reg = registry) {
  const [domain] = c.external_id.split("."), target = { entity_id: c.external_id }, a = c.args ?? {};
  const call = (service, data = {}, d = domain) => ha(`services/${d}/${service}`, { ...target, ...data });
  switch (`${c.kind}:${c.command}`) {
    // A TV's dashboard is a page in its own browser. "browser" opens that browser (Samsung lists it as the source
    // "Internet"); "fullscreen" presses OK on the TV's remote, which is what the dashboard page waits for.
    case "tv:browser": return call("select_source", { source: "Internet" });
    case "tv:fullscreen": {
      const dev = reg.entities.get(c.external_id)?.device_id;
      const remote = dev && [...reg.entities].find(([id, r]) => id.startsWith("remote.") && r.device_id === dev)?.[0];
      if (!remote) throw new Error("This TV has no remote in Home Assistant, so OK cannot be pressed on it.");
      return ha("services/remote/send_command", { entity_id: remote, command: "KEY_ENTER" });
    }
    case "plug:on": case "tv:on": return call("turn_on");
    case "plug:off": case "tv:off": return call("turn_off");
    case "speaker:play": return call("media_play");
    case "speaker:pause": return call("media_pause");
    case "speaker:set": return call("volume_set", { volume_level: a.volume / 100 });
    case "speaker:next": return call("media_next_track");
    case "speaker:previous": return call("media_previous_track");
    case "speaker:mute": return call("volume_mute", { is_volume_muted: a.mute !== false });
    case "speaker:leave": return call("unjoin");
    case "speaker:join": {
      const members = (Array.isArray(a.members) ? a.members : []).filter((m) => typeof m === "string" && /^media_player\.[a-z0-9_]+$/.test(m) && m !== c.external_id).slice(0, 32);
      if (!members.length) throw new Error("No speakers were named to play along.");
      return call("join", { group_members: members });
    }
    case "speaker:favorite": {
      if (typeof a.id !== "string" || !a.id || a.id.length > 80) throw new Error("That favorite was not found.");
      return call("play_media", { media_content_type: "favorite_item_id", media_content_id: a.id });
    }
    case "speaker:source": {
      if (typeof a.source !== "string" || !a.source) throw new Error("No source was named.");
      return call("select_source", { source: a.source.slice(0, 60) });
    }
    case "thermostat:set": {
      const now = await ha(`states/${c.external_id}`), at = now.attributes ?? {};
      if (a.target !== undefined) {
        // A thermostat holding a range keeps its width: the lower edge goes where it was asked, the upper follows.
        if (at.temperature == null && at.target_temp_low != null) {
          const width = Math.max(3, Number(at.target_temp_high) - Number(at.target_temp_low));
          return call("set_temperature", { target_temp_low: a.target, target_temp_high: a.target + width });
        }
        return call("set_temperature", { temperature: a.target });
      }
      const presets = at.preset_modes ?? [], modes = at.hvac_modes ?? [];
      if (a.mode === "eco") {
        if (!presets.includes("eco")) throw new Error("This thermostat has no eco setting.");
        return call("set_preset_mode", { preset_mode: "eco" });
      }
      if (at.preset_mode === "eco") await call("set_preset_mode", { preset_mode: presets.includes("none") ? "none" : presets.find((p) => p !== "eco") ?? "none" });
      const want = a.mode === "auto" ? (modes.includes("heat_cool") ? "heat_cool" : "auto") : a.mode;
      if (modes.length && !modes.includes(want)) throw new Error(`This thermostat has no ${a.mode} setting.`);
      return call("set_hvac_mode", { hvac_mode: want });
    }
    case "lock:lock": return call("lock");
    case "lock:unlock": return call("unlock");
    // UniFi's switch is "network access allowed", so pausing turns it off and resuming turns it on.
    case "network_client:pause": case "network_client:resume":
      if (domain !== "switch") throw new Error("This device's Wi-Fi is not controlled through Home Assistant.");
      return call(c.command === "pause" ? "turn_off" : "turn_on");
    case "garage:open": return call("open_cover");
    case "garage:close": return call("close_cover");
    default: throw new Error(`No Home Assistant action for ${c.kind} ${c.command}.`);
  }
}

// ---------------------------------------------------------------- the loop
let last = "", lastPush = 0, reachable = null;
async function tick() {
  const results = [];
  for (const c of await nidus("nidus_bridge_pull")) {
    try { await run(c); results.push({ id: c.id, ok: true }); } catch (e) { results.push({ id: c.id, ok: false, error: String(e.message ?? e) }); }
  }
  let states;
  try {
    states = await ha("states");
  } catch (e) {
    // The house cannot be heard. Say so to Nidus, so its devices read "Not responding" and nobody trusts stale states.
    if (results.length) await nidus("nidus_bridge_push", { p_states: [], p_results: results });
    if (reachable !== false) { await nidus("nidus_bridge_status", { p_reachable: false }); reachable = false; }
    throw e;
  }
  // Home Assistant's own list of entities says which switches are settings toggles (a speaker's "crossfade", a Wi-Fi
  // network's on/off) and which are things in a room. Without that list every toggle would look like a smart plug,
  // so nothing at all is reported until it has loaded once. After that, a failed refresh keeps the last good list.
  // A switch or sensor the list has never heard of was added a moment ago (a laptop just chosen in UniFi, a new air monitor). The list is
  // read again at once, at most every 20 seconds, so the newcomer is never shown as a smart plug in the meantime.
  // One that is still unknown after a fresh read (set up by hand in a file) is not asked about again.
  const unknown = () => states.filter((e) => /^(switch|sensor|binary_sensor)\./.test(e.entity_id) && !registry.entities.has(e.entity_id)).map((e) => e.entity_id);
  const stranger = registryLoaded && Date.now() - registryAt > 20_000 && unknown().some((id) => !strangers.has(id));
  if (!registryLoaded || stranger || Date.now() - registryAt > 5 * 60_000) {
    try {
      registry = await readRegistry(); registryAt = Date.now(); registryLoaded = true;
      strangers = new Set(unknown());
    } catch (e) {
      if (!registryLoaded) {
        say(`Waiting for Home Assistant's device list (${e.message}). Nothing is reported until it loads.`);
        if (results.length) await nidus("nidus_bridge_push", { p_states: [], p_results: results });
        return false;
      }
      registryAt = Date.now() - 4 * 60_000;
      say(`Could not refresh Home Assistant's device list (${e.message}). Carrying on with the last one.`);
    }
  }
  const devices = toDevices(states);
  const now = JSON.stringify(devices);
  // A full report at least once a minute doubles as the "still here" signal and puts things right after an outage.
  if (now !== last || results.length || reachable !== true || Date.now() - lastPush > 60_000) {
    await nidus("nidus_bridge_push", { p_states: devices, p_results: results });
    last = now; lastPush = Date.now();
  }
  if (reachable !== true) { reachable = true; say(`Connected. Reporting ${devices.length} devices from Home Assistant to Nidus.`); }
  return results.length > 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  say(`Nidus bridge starting. Home Assistant at ${HA_URL}.`);
  for (;;) {
    const busy = await tick().catch((e) => { say(e.message); return false; });
    // Right after a command, look again sooner so the tap shows as done.
    await new Promise((r) => setTimeout(r, busy ? 1000 : 3000));
  }
}
