// The resource panel on the left: imported media, and (in later tabs) text
// styles, transitions, filters, and captions. Media items drag onto the
// timeline or go in at the playhead with a double click.

import {$, US, app, clock, element} from "./util.js";
import {state} from "./model.js";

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

export function renderPanel() {
  const head = $("resource-tabs"), body = $("resources");
  head.replaceChildren(...[...tabs].map(([name, tab]) => element("button", {
    type: "button", className: "tab" + (name === current ? " active" : ""), textContent: tab.label,
    onclick: () => showTab(name)})));
  body.replaceChildren();
  tabs.get(current)?.render(body);
}
