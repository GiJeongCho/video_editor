// The resource panel on the left: imported media, and (in later tabs) text
// styles, transitions, filters, and captions. Media items drag onto the
// timeline or go in at the playhead with a double click.

import {$, US, app, clock, element} from "./util.js";
import {state} from "./model.js";
import {TEXT_TEMPLATES} from "./text.js";

const tabs = new Map();  // name -> {label, render}
let current = "media";

export function addTab(name, label, render) {
  tabs.set(name, {label, render});
}

export function showTab(name) {
  current = name;
  renderPanel();
}

const KIND_LABEL = {video: "영상", audio: "소리", image: "그림"};

function mediaItem(source) {
  const used = state.clips.some(clip => clip.source === source.id)
    || state.overlays.some(item => item.source === source.id)
    || state.sounds.some(sound => sound.source === source.id);
  let preview;
  if (source.kind === "video") {
    preview = element("img", {alt: "", draggable: false, loading: "lazy",
                              src: `/api/thumb/${source.id}?t=${Math.min(US, Math.floor(source.duration / 2))}`});
  } else if (source.kind === "image") {
    preview = element("img", {alt: "", draggable: false, loading: "lazy", src: `/api/media/${source.id}`});
  } else {
    preview = element("span", {className: "sound-icon", textContent: "♪"});
  }
  const detail = source.kind === "image" ? `${source.width}×${source.height}` : clock(source.duration);
  const node = element("div", {className: "media-item" + (used ? " used" : ""), draggable: true,
                               title: `${source.path}\n두 번 클릭하면 재생 위치에 넣습니다. 타임라인으로 끌어 놓을 수도 있습니다.`},
                       element("div", {className: "media-preview"}, preview),
                       element("div", {className: "media-text"},
                               element("span", {className: "media-name", textContent: source.name}),
                               element("span", {className: "media-detail", textContent: `${KIND_LABEL[source.kind]} · ${detail}`})));
  node.dataset.id = source.id;
  node.addEventListener("dragstart", event => {
    event.dataTransfer.setData("application/x-editor-source", source.id);
    event.dataTransfer.effectAllowed = "copy";
  });
  node.addEventListener("dblclick", () => app.placeSource(source.id, null, state.playhead));
  const buttons = element("div", {className: "media-actions"});
  if (source.kind === "image") {
    buttons.append(element("button", {type: "button", textContent: "위에 얹기", title: "영상 위에 그림으로 얹습니다",
                                      onclick: () => app.placeSource(source.id, "lane-effects", state.playhead)}),
                   element("button", {type: "button", textContent: "클립으로", title: "영상 트랙에 사진 클립으로 넣습니다",
                                      onclick: () => app.placeSource(source.id, "lane-video", state.playhead)}));
  } else {
    buttons.append(element("button", {type: "button", textContent: "넣기",
                                      onclick: () => app.placeSource(source.id, null, state.playhead)}));
  }
  node.append(buttons);
  return node;
}

function renderMedia(body) {
  body.append(element("div", {className: "panel-actions"},
                      element("button", {type: "button", className: "primary", textContent: "파일 가져오기",
                                         onclick: () => app.importDialog()})));
  const sources = state.bin.map(id => state.sources[id]).filter(Boolean);
  if (!sources.length) {
    body.append(element("p", {className: "hint", textContent:
      "영상·소리·그림 파일을 가져와 두고 타임라인으로 끌어 놓으세요. 탐색기에서 이 창으로 파일을 끌어 놓아도 됩니다."}));
    return;
  }
  body.append(element("div", {className: "media-list"}, ...sources.map(mediaItem)));
}

addTab("media", "미디어", renderMedia);

export const panelActions = {};  // Filled by main.js: transition(type), filter(preset), text(template).

function renderTransitions(body) {
  body.append(element("p", {className: "hint", textContent:
    "클립을 고른 뒤 누르면 그 클립에서 다음 클립으로 넘어갈 때 효과가 들어갑니다. 고른 클립이 없으면 재생 위치에서 가까운 컷에 넣습니다."}));
  const grid = element("div", {className: "tile-grid"});
  for (const [type, name] of Object.entries(panelActions.transitionNames ?? {})) {
    grid.append(element("button", {type: "button", className: "tile", onclick: () => panelActions.transition(type)},
                        element("span", {className: `tile-art transition-${type}`}),
                        element("span", {textContent: name})));
  }
  body.append(grid);
}

function renderFilters(body) {
  body.append(element("p", {className: "hint", textContent: "고른 클립(없으면 재생 위치의 클립)에 색감을 입힙니다. 세부 조정은 오른쪽 ‘색 보정’에서 합니다."}));
  const grid = element("div", {className: "tile-grid"});
  for (const [preset, name] of Object.entries(panelActions.presetNames ?? {})) {
    grid.append(element("button", {type: "button", className: "tile", onclick: () => panelActions.filter(preset)},
                        element("span", {className: `tile-art filter-${preset}`}),
                        element("span", {textContent: name})));
  }
  body.append(grid);
}

addTab("transitions", "전환", renderTransitions);
addTab("filters", "필터", renderFilters);
addTab("text", "텍스트", body => {
  const grid = element("div", {className: "tile-grid"});
  for (const [key, {name, style}] of Object.entries(TEXT_TEMPLATES)) {
    const sample = element("span", {textContent: "가나다", className: "tile-art text-sample"});
    sample.style.color = style.color || "";
    sample.style.backgroundColor = style.box || "";
    sample.style.fontStyle = style.italic ? "italic" : "";
    grid.append(element("button", {type: "button", className: "tile", disabled: !state.clips.length,
                                  onclick: () => panelActions.text(key)},
                        sample, element("span", {textContent: name})));
  }
  body.append(grid);
});

export function renderPanel() {
  const head = $("resource-tabs"), body = $("resources");
  head.replaceChildren(...[...tabs].map(([name, tab]) => element("button", {
    type: "button", className: "tab" + (name === current ? " active" : ""), textContent: tab.label,
    onclick: () => showTab(name)})));
  body.replaceChildren();
  tabs.get(current)?.render(body);
}
