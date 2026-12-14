// The properties panel for the selected clip, overlay, or sound.

import {US, $, app, button, clamp, clock, element, field} from "./util.js";
import {MIN_ITEM, allSelected, beginChange, endChange, fadeName, find, isVideo, retimeClip, selected, span,
        state, total} from "./model.js";
import {textWidth} from "./text.js";
import {PRESET_NAMES} from "./grade.js";
import {addKey} from "./stage.js";

// Filled by main.js: split, copy, cut, remove, freeze, detach, duplicate, derive, pickLut.
export const actions = {};

export const TRANSITION_NAMES = {
  fade: "디졸브", fadeblack: "검은 화면 거치기", fadewhite: "흰 화면 거치기", wipeleft: "왼쪽으로 닦기",
  wiperight: "오른쪽으로 닦기", wipeup: "위로 닦기", wipedown: "아래로 닦기", slideleft: "왼쪽으로 밀기",
  slideright: "오른쪽으로 밀기", circleopen: "원으로 열기", circleclose: "원으로 닫기",
};

// A titled group of fields that can fold away; remembers whether it was open.
const openSections = new Set(["clip-basic", "overlay-basic"]);
function section(key, title, ...children) {
  const node = element("details", {className: "section", open: openSections.has(key)},
                       element("summary", {textContent: title}), ...children);
  node.addEventListener("toggle", () => (node.open ? openSections.add(key) : openSections.delete(key)));
  return node;
}

// A slider for a number inside a nested object of the item, e.g. grade.exposure.
function nestedRange(label, path, min, max, scale = 1, step = 1) {
  const item = selected();
  const get = target => path.reduce((value, key) => value[key], target);
  const set = (target, value) => {
    const owner = path.slice(0, -1).reduce((value, key) => value[key], target);
    owner[path.at(-1)] = value / scale;
  };
  return rangeField(label, min, max, Math.round(get(item) * scale), (target, value) => set(target, value), step);
}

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
  const minimum = item.end === undefined ? MIN_ITEM : Math.min(MIN_ITEM, item.end - item.start);
  if (key === "start" && item.end !== undefined) item.start = clamp(value, 0, item.end - minimum);
  else if (key === "end") item.end = clamp(value, item.start + minimum, length);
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
    if (state.sources[item.source].audio) panel.append(denoiseField(item));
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
  if (item.kind !== "color") panel.append(gradeSection(item), transformSection(item));
  if (item.kind === "image") panel.append(kenBurnsSection(item));
  if (index < state.clips.length - 1) panel.append(transitionSection(item));
  if (item.kind === "video") {
    panel.append(element("div", {className: "buttons"},
                         button("역재생", () => actions.derive("reverse")),
                         button("흔들림 보정", () => actions.derive("stabilize"))));
    if (state.sources[item.source].derived) {
      panel.append(element("p", {className: "hint", textContent: state.sources[item.source].derived === "reverse"
        ? "거꾸로 재생되는 사본을 쓰는 클립입니다." : "흔들림을 보정한 사본을 쓰는 클립입니다."}));
    }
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

function gradeSection(item) {
  const presets = selectField("필터", "preset", Object.entries(PRESET_NAMES), item.grade.preset,
                              (target, value) => { target.grade.preset = value; });
  const lutName = item.grade.lut ? state.sources[item.grade.lut]?.name : null;
  const lut = field("LUT", element("span", {className: "meta", textContent: lutName ?? "없음"}),
                    lutName ? button("빼기", () => live(target => { target.grade.lut = null; }, true))
                      : button("불러오기", actions.pickLut));
  const reset = button("초기화", () => live(target => {
    for (const key of ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows",
                       "vignette", "sharpen"]) target.grade[key] = 0;
    target.grade.preset = "none";
    target.grade.lut = null;
  }, true));
  return section("clip-grade", "색 보정", presets,
                 nestedRange("노출", ["grade", "exposure"], -100, 100),
                 nestedRange("대비", ["grade", "contrast"], -100, 100),
                 nestedRange("채도", ["grade", "saturation"], -100, 100),
                 nestedRange("색온도", ["grade", "temperature"], -100, 100),
                 nestedRange("틴트", ["grade", "tint"], -100, 100),
                 nestedRange("밝은 곳", ["grade", "highlights"], -100, 100),
                 nestedRange("어두운 곳", ["grade", "shadows"], -100, 100),
                 nestedRange("비네트", ["grade", "vignette"], 0, 100),
                 nestedRange("선명도", ["grade", "sharpen"], 0, 100),
                 lut, element("div", {className: "buttons"}, reset));
}

function transformSection(item) {
  const turn = delta => live(target => { target.transform.rotate = (target.transform.rotate + delta + 360) % 360; }, true);
  const flip = (label, key) => checkField(label, key, item.transform[key], (target, value) => { target.transform[key] = value; });
  return section("clip-transform", "자르기 · 회전 · 확대",
                 field("회전", element("div", {className: "buttons"}, button("↺ 왼쪽", () => turn(-90)),
                                       button("↻ 오른쪽", () => turn(90)),
                                       element("span", {className: "unit", textContent: item.transform.rotate + "°"}))),
                 flip("좌우 반전", "flipH"), flip("상하 반전", "flipV"),
                 nestedRange("왼쪽 자르기", ["transform", "crop", "l"], 0, 45, 100),
                 nestedRange("위 자르기", ["transform", "crop", "t"], 0, 45, 100),
                 nestedRange("오른쪽 자르기", ["transform", "crop", "r"], 0, 45, 100),
                 nestedRange("아래 자르기", ["transform", "crop", "b"], 0, 45, 100),
                 nestedRange("확대", ["transform", "zoom"], 100, 500, 100),
                 nestedRange("가로 위치", ["transform", "panX"], -100, 100, 100),
                 nestedRange("세로 위치", ["transform", "panY"], -100, 100, 100));
}

const KEN_BURNS = {
  "천천히 확대": {from: {zoom: 1, x: 0, y: 0}, to: {zoom: 1.3, x: 0, y: 0}},
  "천천히 축소": {from: {zoom: 1.3, x: 0, y: 0}, to: {zoom: 1, x: 0, y: 0}},
  "왼쪽 → 오른쪽": {from: {zoom: 1.25, x: -1, y: 0}, to: {zoom: 1.25, x: 1, y: 0}},
  "오른쪽 → 왼쪽": {from: {zoom: 1.25, x: 1, y: 0}, to: {zoom: 1.25, x: -1, y: 0}},
};

function kenBurnsSection(item) {
  const choices = Object.entries(KEN_BURNS).map(([name, move]) => button(name, () => live(target => {
    target.kenBurns = JSON.parse(JSON.stringify(move));
  }, true)));
  const children = [element("div", {className: "buttons"}, ...choices,
                            button("끄기", () => live(target => { target.kenBurns = null; }, true)))];
  if (item.kenBurns) {
    children.push(nestedRange("시작 확대", ["kenBurns", "from", "zoom"], 100, 300, 100),
                  nestedRange("끝 확대", ["kenBurns", "to", "zoom"], 100, 300, 100),
                  nestedRange("시작 가로", ["kenBurns", "from", "x"], -100, 100, 100),
                  nestedRange("끝 가로", ["kenBurns", "to", "x"], -100, 100, 100));
  }
  return section("clip-burns", "켄 번즈 (천천히 움직이기)", ...children);
}

function transitionSection(item) {
  const type = element("select", {name: "transition"}, element("option", {value: "", textContent: "없음 (바로 넘어감)"}),
                       ...Object.entries(TRANSITION_NAMES).map(([key, text]) => element("option", {value: key, textContent: text})));
  type.value = item.transition?.type ?? "";
  type.addEventListener("change", () => live(target => {
    target.transition = type.value ? {type: type.value, duration: target.transition?.duration ?? 500_000} : null;
  }, true));
  const children = [field("효과", type)];
  if (item.transition) {
    children.push(field("길이", secondsInput(item.transition.duration, value => live(target => {
      target.transition.duration = Math.max(66_000, value);
    }, true), "0.1"), element("span", {className: "unit", textContent: "초"})));
  }
  children.push(element("p", {className: "hint", textContent: "다음 클립으로 넘어가는 효과입니다. 컷 앞뒤로 절반씩 겹치며, 앞뒤 원본이 모자라면 첫·끝 화면이 멈춰 보입니다."}));
  return section("clip-transition", "전환 (다음 클립으로)", ...children);
}

function keyframeSection(item) {
  const local = state.playhead - item.start;
  const here = item.keys.find(key => Math.abs(key.t - local) < 1000);
  const jump = forward => {
    const times = item.keys.map(key => item.start + key.t);
    const target = forward ? times.find(t => t > state.playhead + 1000) : [...times].reverse().find(t => t < state.playhead - 1000);
    if (target !== undefined) app.seek(target);
  };
  const children = [
    element("div", {className: "buttons"},
            button(here ? "◆ 이 위치 키프레임 있음" : "◆ 여기에 키프레임", () => live(target => { addKey(target); }, true)),
            button("◀", () => jump(false)), button("▶", () => jump(true))),
  ];
  if (item.keys.length) {
    children.push(element("div", {className: "buttons"},
                          ...(here ? [button("이 키프레임 삭제", () => live(target => {
                            target.keys = target.keys.filter(key => Math.abs(key.t - (state.playhead - target.start)) >= 1000);
                          }, true))] : []),
                          button("모두 지우기", () => live(target => {
                            Object.assign(target, {...target.keys[0], keys: []});
                            delete target.t;
                          }, true))),
                  checkField("부드럽게", "ease", item.ease, (target, value) => { target.ease = value; }));
  }
  children.push(element("p", {className: "hint", textContent: item.keys.length
    ? `키프레임 ${item.keys.length}개. 재생 위치를 옮긴 뒤 미리보기에서 상자를 옮기거나 크기를 바꾸면 그 위치에 키프레임이 생깁니다.`
    : "움직이는 대상을 따라가게 하려면, 시작 위치에서 키프레임을 넣고 재생 위치를 옮겨 상자를 옮기세요."}));
  return section("overlay-keys", "움직임 (키프레임)", ...children);
}

const BLEND_NAMES = [["normal", "보통"], ["screen", "스크린 (밝게 합치기)"], ["multiply", "곱하기 (어둡게 합치기)"],
                     ["overlay", "오버레이"], ["lighten", "밝은 쪽"], ["darken", "어두운 쪽"]];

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
    checkField("배경음 자동 낮춤", "duck", item.duck, prop("duck")),
    denoiseField(item),
    element("div", {className: "buttons"}, button("삭제", actions.remove, "danger")),
    element("p", {className: "hint", textContent: "타임라인에서 끌어 옮기고, 오른쪽 끝을 끌어 길이를 줄입니다."}));
}

function denoiseField(item) {
  return rangeField("잡음 제거 (출력)", 0, 100, item.denoise, prop("denoise"));
}

function overlayPanel(panel, item) {
  if (item.type === "fade") {
    $("inspector-title").textContent = fadeName(item.direction);
    panel.append(timeField("시작", item, "start"), timeField("끝", item, "end"),
                 selectField("방향", "direction", [["in", "페이드 인"], ["out", "페이드 아웃"]], item.direction,
                             (target, direction) => { target.direction = direction; }),
                 button("삭제", actions.remove, "danger"));
    return;
  }
  $("inspector-title").textContent = {mosaic: "모자이크", image: "이미지", text: "텍스트", shape: "도형",
                                      video: "화면 속 영상"}[item.type];
  if (item.type === "image" || item.type === "video") {
    panel.append(element("p", {className: "meta", textContent: state.sources[item.source].name}));
  }
  if (item.type === "text") panel.append(...textFields(item));
  panel.append(timeField("시작", item, "start"), timeField("끝", item, "end"));
  if (item.type === "mosaic") {
    panel.append(
      selectField("방식", "style", [["pixel", "모자이크 (픽셀)"], ["blur", "흐리게"]], item.style,
                  (target, value) => { target.style = value; }),
      selectField("모양", "shape", [["rect", "사각형"], ["ellipse", "원형 (얼굴)"]], item.shape || "rect",
                  (target, value) => { target.shape = value; }),
      rangeField("강도", 1, 100, item.strength, (target, value) => { target.strength = value; }));
  } else {
    if (item.type === "shape") {
      panel.append(
        selectField("모양", "shape", [["rect", "사각형"], ["ellipse", "원"], ["arrow", "화살표"], ["line", "선"]], item.shape,
                    (target, value) => { target.shape = value; }),
        colorField("색", item.color, (target, value) => { target.color = value; }),
        checkField("채우기", "fill", item.fill, (target, value) => { target.fill = value; }),
        rangeField("두께", 1, 50, item.thickness, (target, value) => { target.thickness = value; }));
    }
    if (item.type === "video") {
      panel.append(
        field("원본 시작", secondsInput(item.in, value => live(target => {
          target.in = clamp(value, 0, Math.max(0, state.sources[target.source].duration - MIN_ITEM));
          target.end = Math.min(target.end, target.start + state.sources[target.source].duration - target.in);
        }, true), "0.1"), element("span", {className: "unit", textContent: "초"})),
        rangeField("소리", 0, 200, Math.round(item.volume * 100), (target, value) => { target.volume = value / 100; }),
        checkField("음소거", "muted", item.muted, (target, value) => { target.muted = value; }));
      const keyOn = checkField("크로마키", "chroma", Boolean(item.chroma), (target, value) => {
        target.chroma = value ? {color: "#00ff00", similarity: 30, blend: 10} : null;
      });
      const parts = [keyOn];
      if (item.chroma) {
        parts.push(colorField("뺄 색", item.chroma.color, (target, value) => { target.chroma.color = value; }),
                   nestedRange("허용 범위", ["chroma", "similarity"], 1, 100),
                   nestedRange("경계 부드럽게", ["chroma", "blend"], 0, 100),
                   element("p", {className: "hint", textContent: "그린스크린은 초록, 블루스크린은 파랑을 고르세요. 배경이 남으면 허용 범위를 늘립니다."}));
      }
      panel.append(section("overlay-chroma", "크로마키 (배경 지우기)", ...parts));
    }
    panel.append(
      rangeField("불투명도", 0, 100, Math.round(item.opacity * 100), (target, value) => { target.opacity = value / 100; }),
      selectField("합성", "blend", BLEND_NAMES, item.blend, (target, value) => { target.blend = value; }),
      durationField("나타나기", item, "fadeIn", target => target.end - target.start),
      durationField("사라지기", item, "fadeOut", target => target.end - target.start));
  }
  panel.append(keyframeSection(item));
  const hint = item.type === "mosaic"
    ? "상자 안만 가려집니다. 미리보기에서 상자를 끌어 옮기고 오른쪽 아래 모서리로 크기를 바꿉니다. 다른 곳도 가리려면 ‘모자이크’를 다시 눌러 그리세요."
    : "미리보기에서 상자를 끌어 옮기고, 오른쪽 아래 모서리를 끌어 크기를 바꿉니다.";
  panel.append(element("div", {className: "buttons"}, button("삭제", actions.remove, "danger")),
               element("p", {className: "hint", textContent: hint + " 나타나는 시간은 타임라인에서 막대를 끌어 바꿉니다."}));
}

// YouTube chapters: "0:00 Title" lines; YouTube needs the first at 0:00,
// three or more, and each at least 10 seconds long.
function textInput(label, value, apply, maxLength = 80) {
  const input = element(maxLength > 80 ? "textarea" : "input", {ariaLabel: label, value, maxLength});
  input.addEventListener("input", () => live(item => apply(item, input.value), false));
  input.addEventListener("change", () => live(item => apply(item, input.value), true));
  return field(label, input);
}

const prop = key => (item, value) => { item[key] = value; };

function textFields(item) {
  const adjustWidth = key => (target, value) => {
    const center = target.x + target.w / 2;
    target[key] = value;
    target.w = textWidth(target, target.h);
    target.x = clamp(center - target.w / 2, 0, 1 - target.w);
  };
  return [
    textInput("내용", item.text, adjustWidth("text"), 2000),
    section("text-style", "텍스트 스타일",
      textInput("글꼴", item.font, adjustWidth("font")),
      colorField("글자색", item.color, prop("color")),
      checkField("굵게", "bold", item.bold, adjustWidth("bold")),
      checkField("기울임", "italic", item.italic, adjustWidth("italic")),
      selectField("정렬", "align", [["left", "왼쪽"], ["center", "가운데"], ["right", "오른쪽"]], item.align, prop("align")),
      colorField("외곽선", item.stroke, prop("stroke")),
      rangeField("외곽선 두께", 0, 40, item.strokeWidth, adjustWidth("strokeWidth")),
      rangeField("그림자", 0, 100, item.shadow, prop("shadow")),
      colorField("배경색", item.box, prop("box")),
      rangeField("배경 불투명도", 0, 100, item.boxOpacity * 100, (target, value) => { target.boxOpacity = value / 100; }),
      rangeField("줄 간격", 0.8, 3, item.lineHeight, adjustWidth("lineHeight"), 0.1)),
  ];
}

function captionPanel(panel, item) {
  $("inspector-title").textContent = "자막";
  const style = state.subtitles.style;
  const set = key => (_, value) => { style[key] = value; };
  panel.append(textInput("내용", item.text, prop("text"), 500), timeField("시작", item, "start"), timeField("끝", item, "end"),
    section("caption-style", "자막 트랙 스타일",
      textInput("글꼴", style.font, set("font")),
      rangeField("글자 크기", 2, 20, style.size, set("size"), 0.5),
      colorField("글자색", style.color, set("color")),
      checkField("굵게", "bold", style.bold, set("bold")),
      colorField("외곽선", style.outline, set("outline")),
      rangeField("외곽선 두께", 0, 10, style.outlineWidth, set("outlineWidth")),
      colorField("배경색", style.box, set("box")),
      rangeField("배경 불투명도", 0, 100, style.boxOpacity * 100, (_, value) => { style.boxOpacity = value / 100; }),
      selectField("위치", "position", [["bottom", "아래"], ["middle", "가운데"], ["top", "위"]], style.position, set("position")),
      rangeField("화면 여백", 0, 40, style.margin, set("margin"))),
    button("삭제", actions.remove, "danger"));
}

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
  else if (state.selection.kind === "caption") captionPanel(panel, item);
  else overlayPanel(panel, item);
}

export {find};
