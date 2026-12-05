import { OrthographicCamera, Vector3 } from "three";

const cluster = [
  [-1.27, .1, -.7], [-.65, .4, -1.3], [.22, .12, -1.35], [.93, .38, -.86],
  [-1.25, .34, .32], [-.46, .18, -.32], [.36, .55, -.25], [1.21, .14, -.08],
  [-.66, .43, .98], [.15, .19, .75], [.93, .42, .95], [.35, .1, 1.45],
];
const links = [
  [0, 1], [0, 4], [0, 5], [1, 2], [1, 5], [2, 3], [2, 6], [3, 6], [3, 7],
  [4, 5], [4, 8], [5, 6], [5, 8], [5, 9], [6, 7], [6, 9], [6, 10],
  [7, 10], [8, 9], [8, 11], [9, 10], [9, 11], [10, 11],
];
const bridges = [[3, 12], [7, 16]];
const left = cluster.map(([x, y, z]) => new Vector3(x - 2.75, y, z));
const right = cluster.map(([x, y, z]) => new Vector3(x + 2.75, y, z));
const nodes = [...left, ...right];
const paths = [
  { ids: [2, 3, 12, 13, 14], width: 2.8 },
  { ids: [6, 7, 16, 17, 21, 23], width: 2.8 },
  { ids: [10, 7, 16, 17, 18, 19], width: 2.8 },
];

export const labels = ["a  均匀需求", "b  热点需求"];
export const palette = {
  left: "#1a638c", right: "#187d70", wire: "#90a4af", bridge: "#405463",
  flow: "#b64920", ink: "#182c3a", outline: "#c3cfd5",
};

function cameraFor(azimuth, elevation) {
  const camera = new OrthographicCamera(-4.85, 4.85, 2.425, -2.425, .1, 50);
  const distance = 13;
  camera.position.set(
    distance * Math.sin(azimuth) * Math.cos(elevation),
    distance * Math.sin(elevation),
    distance * Math.cos(azimuth) * Math.cos(elevation),
  );
  camera.lookAt(0, .35, 0);
  camera.updateMatrixWorld();
  return camera;
}

function groupOutline(points) {
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const rx = (Math.max(...xs) - Math.min(...xs)) / 2;
  const ry = (Math.max(...ys) - Math.min(...ys)) / 2;
  // Enclose the projected node disks, including when the viewing angle changes.
  const fit = Math.max(...points.map(([x, y]) => Math.hypot((x - cx) / rx, (y - cy) / ry)));
  const padding = 0.062;
  return Array.from({ length: 64 }, (_, i) => {
    const angle = i * 2 * Math.PI / 64;
    return [cx + (rx * fit + padding) * Math.cos(angle), cy + (ry * fit + padding) * Math.sin(angle)];
  });
}

export function projectScene(azimuth = -.17, elevation = .72) {
  const camera = cameraFor(azimuth, elevation);
  const project = position => position.clone().project(camera).toArray().map(n => Number(n.toFixed(5)));
  const projected = nodes.map(project);
  return {
    outlines: [groupOutline(projected.slice(0, 12)), groupOutline(projected.slice(12))],
    nodes: projected,
    wires: [...links, ...links.map(pair => pair.map(id => id + 12))],
    bridges,
    demands: [paths, [
      { ids: [2, 3, 12, 13, 14], width: 1.4 },
      { ids: [10, 7, 16, 17, 18, 19], width: 1.4 },
      { ids: [6, 7, 16, 17, 21, 23], width: 5.1 },
    ]],
    hotspot: 23,
  };
}

export function mountDemo(root) {
  let azimuth = -.17;
  let elevation = .72;
  let pointer;
  const ns = "http://www.w3.org/2000/svg";
  const panelNodes = Array.from(root.querySelectorAll("svg"));
  function render() {
    const scene = projectScene(azimuth, elevation);
    panelNodes.forEach((panel, index) => {
      panel.replaceChildren();
      const svg = (name, attrs) => {
        const element = document.createElementNS(ns, name);
        for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
        panel.append(element);
      };
      const xy = ([x, y]) => [(x + 1) * 290, (1 - y) * 145];
      const path = coordinates => coordinates.map(point => xy(point).join(",")).join(" ");
      scene.outlines.forEach((outline, side) => svg("polygon", {
        points: path(outline), fill: side ? "#edf6f4" : "#edf4f8", "fill-opacity": ".7", stroke: palette.outline,
      }));
      for (const pair of [...scene.wires, ...scene.bridges]) {
        const crossing = pair[0] < 12 && pair[1] >= 12;
        svg("polyline", { points: path(pair.map(id => scene.nodes[id])), fill: "none",
          stroke: crossing ? palette.bridge : palette.wire, "stroke-width": crossing ? 2 : 1.15 });
      }
      scene.demands[index].forEach(({ ids, width }) => svg("polyline", {
        points: path(ids.map(id => scene.nodes[id])), fill: "none", stroke: palette.flow,
        "stroke-width": width, "stroke-linejoin": "round", "stroke-linecap": "round",
      }));
      scene.nodes.map((position, id) => ({ position, id })).sort((a, b) => b.position[2] - a.position[2])
        .forEach(({ position, id }) => {
          const [x, y] = xy(position);
          const hot = index === 1 && id === scene.hotspot;
          if (hot) svg("circle", { cx: x, cy: y, r: 11, fill: "none", stroke: palette.flow, "stroke-width": 2 });
          svg("circle", { cx: x, cy: y, r: 5, fill: id < 12 ? palette.left : palette.right,
            stroke: "white", "stroke-width": 1 });
        });
    });
  }
  for (const panel of panelNodes) {
    panel.addEventListener("pointerdown", event => {
      panel.setPointerCapture(event.pointerId);
      pointer = [event.clientX, event.clientY];
    });
    panel.addEventListener("pointermove", event => {
      if (!pointer) return;
      azimuth -= (event.clientX - pointer[0]) * .009;
      elevation = Math.min(1.38, Math.max(.19, elevation + (event.clientY - pointer[1]) * .008));
      pointer = [event.clientX, event.clientY];
      render();
    });
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
      panel.addEventListener(event, () => { pointer = undefined; });
    }
  }
  root.querySelectorAll("[data-turn]").forEach(button => button.addEventListener("click", () => {
    azimuth += Number(button.dataset.turn);
    render();
  }));
  root.querySelector("[data-reset]").addEventListener("click", () => {
    azimuth = -.17;
    elevation = .72;
    render();
  });
  render();
}
