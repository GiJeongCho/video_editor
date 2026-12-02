import {US, app, button, clock, element, post} from "./util.js";
import {audioEdit, change, newId, state, total} from "./model.js";
import {watchJob} from "./jobs.js";
import {addTab} from "./panels.js";

const MAX_CUES = 5000;
let generating = false;

function addCaption() {
  const end = total(), start = Math.min(state.playhead, Math.max(0, end - 100_000));
  const item = {id: newId(), start, end: Math.min(end, start + 2 * US), text: "자막"};
  change(() => {
    state.subtitles.items.push(item);
    state.selection = {kind: "caption", id: item.id};
    state.picked = [];
  });
  app.seek(start);
}

async function generate(language) {
  if (generating || !state.clips.length) return;
  const audio = audioEdit(), audioKey = JSON.stringify(audio);
  const captionsKey = JSON.stringify(state.subtitles.items);
  const first = state.clips[0].id;
  generating = true;
  app.refresh();
  const finish = message => {
    generating = false;
    app.refresh();
    app.setStatus(message);
  };
  try {
    const job = await post("/api/captions", {project: audio, language});
    app.setStatus("편집된 소리에서 자동 자막을 만드는 중입니다.");
    watchJob(job, {
      onDone: done => {
        if (first !== state.clips[0]?.id || audioKey !== JSON.stringify(audioEdit())
            || captionsKey !== JSON.stringify(state.subtitles.items)) {
          finish("편집이 바뀌었습니다. 현재 편집에서 자동 자막을 다시 실행하세요.");
          return;
        }
        if (!done.result.items.length) {
          finish("말소리를 찾지 못했습니다.");
          return;
        }
        replaceCaptions(done.result.items);
        finish(`자동 자막 ${done.result.items.length}개를 넣었습니다.`);
      },
      onFail: failed => finish(failed.error),
      onCancel: () => finish("자동 자막을 취소했습니다."),
    });
  } catch (error) {
    finish(error.message);
  }
}

function replaceCaptions(cues) {
  change(() => {
    state.subtitles.items = cues.map(cue => ({...cue, id: newId()}));
    state.selection = null;
    state.picked = [];
  });
}

const TIME = /^(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{3})$/;

function parseTime(value) {
  const match = TIME.exec(value);
  if (!match) return NaN;
  const [, h = "0", m, s, ms] = match;
  if (+m >= 60 || +s >= 60) return NaN;
  return ((+h * 3600 + +m * 60 + +s) * 1000 + +ms) * 1000;
}

async function importCaptions(file) {
  const first = state.clips[0]?.id;
  try {
    if (file.size > 4 * 1024 * 1024) throw new Error("자막 파일의 최대 크기는 4MB입니다.");
    const content = (await file.text()).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (first !== state.clips[0]?.id) return;
    const cues = [];
    for (const block of content.split(/\n[ \t]*\n/)) {
      const lines = block.split("\n");
      if (/^(WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue;
      const timeLine = lines.findIndex(line => line.includes("-->"));
      if (timeLine < 0) throw new Error("SRT 또는 VTT 자막의 시간 형식을 확인하세요.");
      const [from, to] = lines[timeLine].split(/\s*-->\s*/).map(time => time.trim().split(/\s+/)[0]);
      const start = parseTime(from), end = Math.min(parseTime(to), total());
      const text = lines.slice(timeLine + 1).join("\n").trim().slice(0, 500);
      if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("자막의 시작 또는 끝 시간이 잘못됐습니다.");
      if (start < end && text) cues.push({start, end, text});
    }
    if (!cues.length) throw new Error("편집 길이 안에 들어오는 자막이 없습니다.");
    if (cues.length > MAX_CUES) throw new Error("한 프로젝트에 자막을 5,000개까지 넣을 수 있습니다.");
    replaceCaptions(cues);
    app.setStatus(`자막 ${cues.length}개를 불러왔습니다.`);
  } catch (error) {
    app.setStatus(error.message);
  }
}

function stamp(ticks, separator) {
  const ms = Math.floor(ticks / 1000);
  const pad = n => String(n).padStart(2, "0");
  return [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60].map(pad).join(":")
    + separator + String(ms % 1000).padStart(3, "0");
}

function downloadCaptions(format) {
  const vtt = format === "vtt", separator = vtt ? "." : ",";
  const cues = [...state.subtitles.items].filter(item => item.start < total() && item.text.trim())
    .sort((a, b) => a.start - b.start);
  const content = cues.map(({start, end, text}, i) => [
    i + 1, `${stamp(start, separator)} --> ${stamp(Math.min(end, total()), separator)}`, text.trim(),
  ].join("\n")).join("\n\n");
  const url = URL.createObjectURL(new Blob([vtt ? "WEBVTT\n\n" : "\uFEFF", content, "\n"], {type: "text/plain;charset=utf-8"}));
  element("a", {href: url, download: `자막.${format}`}).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let language = "auto";
addTab("captions", "자막", body => {
  const canEdit = state.clips.length > 0, cues = [...state.subtitles.items].sort((a, b) => a.start - b.start);
  const input = element("input", {type: "file", accept: ".srt,.vtt", hidden: true});
  input.onchange = () => { if (input.files[0]) importCaptions(input.files[0]); };
  const select = element("select", {ariaLabel: "음성 언어"},
    ...[["auto", "언어 자동 감지"], ["ko", "한국어"], ["en", "영어"], ["ja", "일본어"]].map(([value, label]) =>
      element("option", {value, textContent: label})));
  select.value = language;
  select.onchange = () => { language = select.value; };
  const add = button("자막 추가", addCaption, "primary");
  const auto = button(cues.length ? "자동 자막으로 교체" : "자동 자막", () => generate(language));
  const load = button(cues.length ? "SRT/VTT로 교체" : "SRT/VTT 가져오기", () => input.click());
  add.disabled = !canEdit || cues.length >= MAX_CUES;
  auto.disabled = !canEdit || generating || !app.engineReady?.();
  load.disabled = !canEdit;
  const saveSrt = button("SRT 저장", () => downloadCaptions("srt"));
  const saveVtt = button("VTT 저장", () => downloadCaptions("vtt"));
  saveSrt.disabled = saveVtt.disabled = !cues.length;
  const list = element("div", {className: "caption-list"});
  for (const item of cues) list.append(button(`${clock(item.start)} · ${item.text}`, () => {
    app.select({kind: "caption", id: item.id});
    app.seek(item.start);
  }));
  body.append(input, element("div", {className: "panel-actions caption-actions"}, add, select, auto, load, saveSrt, saveVtt), list);
});
