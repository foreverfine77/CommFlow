import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const modulePath = process.argv[2];
const licensePath = process.argv[3];
if (!modulePath || !licensePath) throw new Error("Supply the Three.js 0.180.0 core module and MIT license paths.");
const out = resolve("output/community-flow");
await mkdir(out, { recursive: true });
const source = await readFile(new URL("./community-flow.mjs", import.meta.url), "utf8");
const renderSource = source.replace('from "three"', "from " + JSON.stringify(pathToFileURL(resolve(modulePath)).href));
const { projectScene, labels, palette } = await import("data:text/javascript;base64," + Buffer.from(renderSource).toString("base64"));
const scene = projectScene();
const threeCore = gzipSync(await readFile(modulePath)).toString("base64");
const license = await readFile(licensePath, "utf8");
await mkdir("tmp/three", { recursive: true });
await writeFile("tmp/three/community-flow.json", JSON.stringify({ ...scene, labels, palette }));
await writeFile(join(out, "community-flow.html"), [
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>双社团网络中的需求变化</title>',
  '<style>body{margin:0;background:#f4f8fa;color:#182c3a;font:17px/1.55 "Times New Roman",SimSun,serif}',
  'main{max-width:1180px;margin:0 auto;padding:clamp(18px,4vw,48px)}h1{font-size:clamp(25px,4vw,38px);margin:0 0 10px}',
  '.panels{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,390px),1fr));gap:18px}',
  'figure{margin:0;background:white;border:1px solid #d1dde2}figcaption{padding:13px 17px 0;font-size:19px}',
  'svg{display:block;width:100%;touch-action:none;cursor:grab}svg:active{cursor:grabbing}svg:focus-visible,button:focus-visible{outline:3px solid #187d70}',
  '.controls{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}button{font:inherit;color:inherit;background:white;border:1px solid #a2b4bd;padding:5px 13px;border-radius:4px;cursor:pointer}',
  '.swatch{display:inline-block;width:17px;height:3px;background:#b64920;vertical-align:middle;margin-right:5px}.note{max-width:52em}</style>',
  '<main><h1>双社团网络中的需求变化</h1><p>拖动任一面板，两图同步旋转。</p>',
  '<div class="panels">' + labels.map(label => '<figure><figcaption>' + label + '</figcaption><svg viewBox="0 0 580 290" role="img" aria-label="' + label + '"></svg></figure>').join("") + '</div>',
  '<div class="controls"><button type="button" data-turn="-0.18">向左转</button><button type="button" data-turn="0.18">向右转</button><button type="button" data-reset>恢复论文视角</button></div>',
  '<p class="note"><span class="swatch"></span>示例路径从左侧社团指向右侧，圈出热点。节点与路径是简化示意，线宽表示相对需求，定量结果见论文中的队列曲线。</p>',
  '<p id="load-status" role="status"></p></main>',
  '<!-- Three.js 0.180.0 license\n' + license + '\n-->',
  '<script id="three-core" type="text/plain">' + threeCore + '</script>',
  '<script type="module">',
  'const status = document.querySelector("#load-status");',
  'try {',
  '  const bytes = Uint8Array.from(atob(document.querySelector("#three-core").textContent), char => char.charCodeAt(0));',
  '  const decoded = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));',
  '  const library = URL.createObjectURL(await new Response(decoded, {headers:{"Content-Type":"text/javascript"}}).blob());',
  '  const source = ' + JSON.stringify(source) + ';',
  '  const module = new Blob([source.replace(\'from "three"\', "from " + JSON.stringify(library))], {type:"text/javascript"});',
  '  const demo = await import(URL.createObjectURL(module));',
  '  demo.mountDemo(document.querySelector("main"));',
  '} catch (error) { status.textContent = "此浏览器未能加载 3D 图。请用新版 Edge、Chrome 或 Firefox 打开。"; console.error(error); }',
  '</script></html>',
].join("\n"));
console.log(out);
