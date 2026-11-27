// The properties panel for the selected clip, overlay, or sound.

import {US, $, app, button, clamp, clock, element, field} from "./util.js";
import {MIN_ITEM, allSelected, beginChange, endChange, find, isVideo, retimeClip, selected, span,
        state, total} from "./model.js";
import {textWidth} from "./text.js";

export const actions = {};  // Filled by main.js: split, copy, cut, remove, freeze, detach, duplicate.

// Apply an inspector edit to the selected item, live; one undo step per gesture.
export function live(apply, finished) {
  const item = selected();
  if (!item) return;
  beginChange();
  apply(item);
  if (finished) { endChange(); app.refresh(true); } else { app.renderTimeline(); app.renderFrame(); }
}

function setTime(item, key, value) {
  const length = total();
  if (key === "t") { item.t = Math.round(clamp(value, 0, length)); return; }
  if (key === "start" && state.selection.kind === "overlay") item.start = clamp(value, 0, item.end - MIN_ITEM);
  else if (key === "end") item.end = clamp(value, item.start + MIN_ITEM, length);
  else if (key === "start") item.start = clamp(value, 0, Math.max(0, length - MIN_ITEM));
  else item.length = clamp(value, MIN_ITEM, state.sources[item.source].duration - item.in);
  item[key] = Math.round(item[key]);
}

function secondsInput(value, onChange, step = "0.01") {
  const input = element("input", {type: "number", step, min: "0", value: (value / US).toFixed(2)});
  input.addEventListener("change", () => {
    if (Number.isFinite(input.valueAsNumber) && input.valueAsNumber >= 0) onChange(Math.round(input.valueAsNumber * US));
  });
  return input;
}

function timeField(label, item, key) {
  const input = secondsInput(item[key], value => live(target => setTime(target, key, value), true));
  const now = button("현재", () => live(target => setTime(target, key, key === "length"
    ? state.playhead - target.start : state.playhead), true));
  now.title = "재생 위치로";
  return field(label, input, now);
}

// A plain number of seconds (fades), kept within `limit`.
function durationField(label, item, key, limit) {
  return field(label, secondsInput(item[key], value => live(target => {
    target[key] = clamp(value, 0, limit(target));
  }, true), "0.1"), element("span", {className: "unit", textContent: "초"}));
}

function rangeField(label, min, max, value, apply, step = 1) {
  const input = element("input", {type: "range", min, max, step, value});
  const shown = element("span", {className: "unit", textContent: String(value)});
  input.addEventListener("input", () => {
    shown.textContent = input.value;
    live(item => apply(item, input.valueAsNumber), false);
  });
  input.addEventListener("change", () => live(item => apply(item, input.valueAsNumber), true));
  return field(label, input, shown);
}

function selectField(label, name, options, value, apply) {
  const select = element("select", {name}, ...options.map(([key, text]) =>
    element("option", {value: String(key), textContent: text})));
  select.value = String(value);
  select.addEventListener("change", () => live(item => apply(item, select.value), true));
  return field(label, select);
}

function checkField(label, name, value, apply) {
  const input = element("input", {type: "checkbox", name, checked: value});
  input.addEventListener("change", () => live(item => apply(item, input.checked), true));
  return field(label, element("label", {className: "check"}, input, element("span", {textContent: "켜기"})));
}

function colorField(label, value, apply) {
  const input = element("input", {type: "color", value});
  input.addEventListener("input", () => live(item => apply(item, input.value), false));
  input.addEventListener("change", () => live(() => {}, true));
  return field(label, input);
}

function keyGuide() {
  const keys = [["Space", "재생 / 정지"], ["S", "재생 위치에서 분할"], ["Delete", "선택 항목 삭제"],
    ["I / O", "구간 시작 / 끝 표시"], ["Shift+Delete", "표시 구간 삭제"], ["Ctrl+C / V", "클립 복사 / 붙여넣기"],
    ["Ctrl+X", "클립 잘라내기"], ["Ctrl+Z / Y", "되돌리기 / 다시 실행"], ["← / →", "1프레임 이동 (Shift: 1초)"],
    ["Ctrl+S", "프로젝트 저장 (Shift: 다른 이름)"], ["Ctrl+O", "프로젝트 열기"], ["Ctrl+휠", "타임라인 확대 / 축소"]];
  return element("div", {className: "keys"}, ...keys.flatMap(([key, text]) => [
    element("kbd", {textContent: key}), element("span", {textContent: text})]));
}

const SPEEDS = [[0.25, "0.25배"], [0.5, "0.5배"], [0.75, "0.75배"], [1, "보통 (1배)"], [1.25, "1.25배"],
                [1.5, "1.5배"], [2, "2배"], [3, "3배"], [4, "4배"], [8, "8배"]];
const FITS = [["fit", "맞춤 (여백)"], ["fill", "채우기 (잘림)"], ["blur", "흐린 배경으로 채우기"]];

function clipPanel(panel, item) {
  const index = state.clips.indexOf(item);
  const length = span(item);
  const retime = apply => {
    beginChange();
    retimeClip(index, apply);
    endChange();
    app.refresh(true);
  };
  const title = $("inspector-title");
  if (item.kind === "video") {
    title.textContent = "영상 클립";
    panel.append(element("p", {className: "meta", textContent: state.sources[item.source].name}),
                 field("원본", element("span", {textContent: `${clock(item.in)} – ${clock(item.out)}`})),
                 field("길이", element("span", {textContent: clock(length)})));
    const speeds = SPEEDS.some(([value]) => value === item.speed) ? SPEEDS : [...SPEEDS, [item.speed, `${item.speed}배`]];
    const speed = element("select", {name: "speed"}, ...speeds.map(([value, text]) =>
      element("option", {value: String(value), textContent: text})));
    speed.value = String(item.speed);
    speed.addEventListener("change", () => retime(clip => { clip.speed = Number(speed.value); }));
    panel.append(field("속도", speed),
                 rangeField("소리", 0, 200, Math.round(item.volume * 100), (target, value) => { target.volume = value / 100; }),
                 checkField("음소거", "muted", item.muted, (target, value) => { target.muted = value; }),
                 durationField("소리 시작", item, "audioFadeIn", target => span(target)),
                 durationField("소리 끝", item, "audioFadeOut", target => span(target)));
  } else {
    title.textContent = item.kind === "image" ? "사진 클립" : "단색 클립";
    if (item.kind === "image") panel.append(element("p", {className: "meta", textContent: state.sources[item.source].name}));
    else panel.append(colorField("색", item.color, (target, value) => { target.color = value; }));
    panel.append(field("길이", secondsInput(length, value => retime(clip => {
      clip.out = Math.max(MIN_ITEM, value);
    }), "0.1"), element("span", {className: "unit", textContent: "초"})));
  }
  if (item.kind !== "color") {
    panel.append(selectField("화면 맞춤", "fit", FITS, item.fit, (target, value) => { target.fit = value; }));
  }
  panel.append(durationField("페이드 인", item, "fadeIn", target => span(target)),
               durationField("페이드 아웃", item, "fadeOut", target => span(target)),
               element("div", {className: "buttons"}, button("분할", actions.split), button("복사", actions.copy),
                       button("잘라내기", actions.cut), button("복제", actions.duplicate),
                       ...(isVideo(item) ? [button("정지 화면", actions.freeze)] : []),
                       ...(isVideo(item) && state.sources[item.source].audio && !item.muted
                         ? [button("오디오 분리", actions.detach)] : []),
                       button("삭제", actions.remove, "danger")),
               element("p", {className: "hint", textContent: "페이드는 검은 화면에서 나타나거나 검은 화면으로 사라집니다. 다른 곳에 넣으려면 복사(또는 잘라내기)한 뒤 재생 위치를 옮기고 붙여넣기를 누르세요."}));
}

function soundPanel(panel, item) {
  $("inspector-title").textContent = "효과음";
  panel.append(
    element("p", {className: "meta", textContent: state.sources[item.source].name}),
    timeField("시작", item, "start"), timeField("길이", item, "length"),
    field("앞 자르기", secondsInput(item.in, value => live(target => {
      target.in = clamp(value, 0, state.sources[target.source].duration - MIN_ITEM);
      target.length = Math.min(target.length, state.sources[target.source].duration - target.in);
    }, true), "0.1"), element("span", {className: "unit", textContent: "초"})),
    rangeField("크기", 0, 200, Math.round(item.volume * 100), (target, value) => { target.volume = value / 100; }),
    durationField("페이드 인", item, "fadeIn", target => target.length),
    durationField("페이드 아웃", item, "fadeOut", target => target.length),
    element("div", {className: "buttons"}, button("삭제", actions.remove, "danger")),
    element("p", {className: "hint", textContent: "타임라인에서 끌어 옮기고, 오른쪽 끝을 끌어 길이를 줄입니다."}));
}

function overlayPanel(panel, item) {
  $("inspector-title").textContent = {mosaic: "모자이크", image: "이미지", text: "텍스트", shape: "도형",
                                      video: "화면 속 영상"}[item.type];
  if (item.type === "image" || item.type === "video") {
    panel.append(element("p", {className: "meta", textContent: state.sources[item.source].name}));
  }
  if (item.type === "text") {
    const text = element("input", {type: "text", value: item.text});
    text.addEventListener("input", () => live(target => {
      const center = target.x + target.w / 2;
      target.text = text.value;
      target.w = textWidth(target, target.h);
      target.x = clamp(center - target.w / 2, 0, 1 - target.w);
    }, false));
    text.addEventListener("change", () => live(() => {}, true));
    panel.append(field("내용", text), colorField("색", item.color, (target, value) => { target.color = value; }));
  }
  panel.append(timeField("시작", item, "start"), timeField("끝", item, "end"));
  if (item.type === "mosaic") {
    panel.append(
      selectField("방식", "style", [["pixel", "모자이크 (픽셀)"], ["blur", "흐리게"]], item.style,
                  (target, value) => { target.style = value; }),
      selectField("모양", "shape", [["rect", "사각형"], ["ellipse", "원형 (얼굴)"]], item.shape || "rect",
                  (target, value) => { target.shape = value; }),
      rangeField("강도", 1, 100, item.strength, (target, value) => { target.strength = value; }));
  } else {
    panel.append(
      rangeField("불투명도", 0, 100, Math.round(item.opacity * 100), (target, value) => { target.opacity = value / 100; }),
      durationField("나타나기", item, "fadeIn", target => target.end - target.start),
      durationField("사라지기", item, "fadeOut", target => target.end - target.start));
  }
  const hint = item.type === "mosaic"
    ? "상자 안만 가려집니다. 미리보기에서 상자를 끌어 옮기고 오른쪽 아래 모서리로 크기를 바꿉니다. 다른 곳도 가리려면 ‘모자이크’를 다시 눌러 그리세요."
    : "미리보기에서 상자를 끌어 옮기고, 오른쪽 아래 모서리를 끌어 크기를 바꿉니다.";
  panel.append(element("div", {className: "buttons"}, button("삭제", actions.remove, "danger")),
               element("p", {className: "hint", textContent: hint + " 나타나는 시간은 타임라인에서 막대를 끌어 바꿉니다."}));
}

// YouTube chapters: "0:00 Title" lines; YouTube needs the first at 0:00,
// three or more, and each at least 10 seconds long.
function chapterText() {
  const markers = [...state.markers].sort((a, b) => a.t - b.t);
  const label = t => {
    const whole = Math.floor(t / US), hours = Math.floor(whole / 3600);
    const rest = `${Math.floor(whole / 60) % 60}:${String(whole % 60).padStart(2, "0")}`;
    return hours ? `${hours}:${rest.padStart(5, "0")}` : rest;
  };
  const lines = markers.map(marker => `${label(marker.t)} ${marker.name || "챕터"}`);
  const problems = [];
  if (!markers.length || markers[0].t >= US) problems.push("첫 챕터는 0:00에 있어야 합니다");
  if (markers.length < 3) problems.push("챕터가 3개 이상이어야 합니다");
  const ends = [...markers.slice(1).map(marker => marker.t), total()];
  if (markers.some((marker, i) => ends[i] - marker.t < 10 * US)) problems.push("챕터마다 10초 이상이어야 합니다");
  return {text: lines.join("\n"), problems};
}

function markerPanel(panel, item) {
  $("inspector-title").textContent = "마커";
  const name = element("input", {type: "text", value: item.name, maxLength: 100});
  name.addEventListener("input", () => live(target => { target.name = name.value; }, false));
  name.addEventListener("change", () => live(() => {}, true));
  const colors = element("div", {className: "swatches"}, ...actions.markerColors.map(color => element("button", {
    type: "button", className: "swatch" + (color === item.color ? " active" : ""), title: color,
    style: `background:${color}`, onclick: () => live(target => { target.color = color; }, true)})));
  const {text, problems} = chapterText();
  const copyChapters = button("유튜브 챕터 복사", async () => {
    try {
      await navigator.clipboard.writeText(text);
      app.setStatus("챕터 목록을 복사했습니다. 유튜브 설명란에 붙여 넣으세요." + (problems.length ? ` (주의: ${problems.join(", ")})` : ""));
    } catch {
      app.setStatus("클립보드에 쓸 수 없습니다. 아래 목록을 직접 복사하세요.");
    }
  });
  panel.append(field("이름", name), field("색", colors), timeField("위치", item, "t"),
               element("div", {className: "buttons"}, button("이 위치로", () => app.seek(item.t)),
                       button("삭제", actions.remove, "danger")),
               element("h3", {className: "subhead", textContent: "챕터 목록"}),
               element("pre", {className: "chapters", textContent: text || "마커가 없습니다."}),
               element("div", {className: "buttons"}, copyChapters),
               element("p", {className: "hint", textContent: problems.length
                 ? `유튜브 챕터 조건: ${problems.join(", ")}.` : "유튜브 챕터 조건을 모두 갖췄습니다."}));
}

function groupPanel(panel, items) {
  $("inspector-title").textContent = `${items.length}개 선택`;
  const counts = {};
  const names = {clip: "클립", overlay: "효과", sound: "효과음", marker: "마커", caption: "자막"};
  for (const {kind} of items) counts[kind] = (counts[kind] ?? 0) + 1;
  panel.append(element("p", {className: "meta", textContent: Object.entries(counts)
                 .map(([kind, count]) => `${names[kind]} ${count}개`).join(", ")}),
               element("div", {className: "buttons"}, button("복사", actions.copy), button("잘라내기", actions.cut),
                       button("복제", actions.duplicate), button("삭제", actions.remove, "danger")),
               element("p", {className: "hint", textContent: "효과와 효과음은 함께 끌어 옮길 수 있습니다. Ctrl+클릭으로 더하거나 뺍니다."}));
}

export function renderInspector(force = false) {
  const panel = $("inspector");
  const key = state.selection ? state.selection.kind + state.selection.id + state.picked.length : "";
  if (!force && key === panel.dataset.key && panel.contains(document.activeElement)) return;
  panel.dataset.key = key;
  panel.replaceChildren();
  const item = selected();
  if (!item) {
    $("inspector-title").textContent = "속성";
    panel.append(element("p", {className: "hint", textContent: state.clips.length
      ? "타임라인이나 미리보기에서 항목을 고르면 여기서 바꿀 수 있습니다." : "영상을 열면 편집을 시작합니다."}), keyGuide());
    return;
  }
  const items = allSelected();
  if (items.length > 1) groupPanel(panel, items);
  else if (state.selection.kind === "clip") clipPanel(panel, item);
  else if (state.selection.kind === "sound") soundPanel(panel, item);
  else if (state.selection.kind === "marker") markerPanel(panel, item);
  else overlayPanel(panel, item);
}

export {find};
