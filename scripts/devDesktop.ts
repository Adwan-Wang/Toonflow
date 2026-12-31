import { $ } from "bun";
import { existsSync } from "@toonflow/file";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";

// 一键启动桌面热更新开发：Vite 提供页面热更新，桌面内嵌服务保持在同进程。
const projectDir = resolve(import.meta.dirname, "..");
const webDir = resolve(projectDir, "apps/web");
const buildWeb = resolve(projectDir, "build/web");
const electrobunCli = resolve(projectDir, "apps/desktop/node_modules/electrobun/bin/electrobun.cjs");

async function freePort() {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolvePort(port));
    });
  });
}

async function waitForVite(port: number, process: ReturnType<typeof Bun.spawn>) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error("Vite 开发服务提前退出");
    const connected = await new Promise<boolean>(resolveConnected => {
      const socket = createConnection({ port, host: "127.0.0.1" });
      const finish = (value: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolveConnected(value);
      };
      socket.setTimeout(1000, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
    if (connected) return;
    await Bun.sleep(200);
  }
  throw new Error("等待 Vite 开发服务超时");
}

if (!existsSync(electrobunCli)) {
  console.log("未找到桌面依赖，正在安装工作区依赖...");
  await $`${process.execPath} install`.cwd(projectDir);
}
if (!existsSync(resolve(projectDir, ".hutch/devkit/.complete"))) {
  console.log("正在准备 Electrobun SDK...");
  await $`${process.execPath} ${electrobunCli} prepare`.cwd(projectDir);
}
if (!existsSync(resolve(buildWeb, "index.html"))) {
  console.log("正在生成桌面随包 Web 资源...");
  await $`${process.execPath} run build`.cwd(webDir);
}

let webPort = await freePort();
let desktopPort = await freePort();
while (desktopPort === webPort) desktopPort = await freePort();

const devUrl = `http://127.0.0.1:${webPort}`;
console.log(`启动桌面开发环境：页面 ${devUrl}，桌面服务 127.0.0.1:${desktopPort}`);

const vite = Bun.spawn({
  cmd: [process.execPath, "x", "vite", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"],
  cwd: webDir,
  env: {
    ...process.env,
    TOONFLOW_SERVER_PORT: String(desktopPort),
    TOONFLOW_DESKTOP_DEV_PROXY: "1",
  },
  stdio: ["ignore", "inherit", "inherit"],
});

try {
  await waitForVite(webPort, vite);
} catch (error) {
  vite.kill();
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const hasPluginBuilds = ["tools", "nodes", "ext", "panel"].every(group => existsSync(resolve(projectDir, "build", group)));
const skipPlugins = hasPluginBuilds && process.env.TOONFLOW_REBUILD_PLUGINS !== "1";

const desktop = Bun.spawn({
  cmd: [process.execPath, resolve(projectDir, "apps/desktop/scripts/build.ts"), "dev"],
  cwd: projectDir,
  env: {
    ...process.env,
    NODE_ENV: "dev",
    TOONFLOW_DESKTOP_DEV_URL: devUrl,
    TOONFLOW_DESKTOP_SERVER_PORT: String(desktopPort),
    TOONFLOW_SKIP_PLUGINS: skipPlugins ? "1" : "0",
  },
  stdio: ["inherit", "inherit", "inherit"],
});
if (skipPlugins) console.log("已复用 build/ 下的插件产物；改动插件后请先执行 bun run dev:plugins，或带 TOONFLOW_REBUILD_PLUGINS=1 重新启动。");

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  desktop.kill();
  vite.kill();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", stop);

const firstExit = await Promise.race([
  desktop.exited.then(code => ({ source: "desktop", code })),
  vite.exited.then(code => ({ source: "vite", code })),
]);
if (!stopping) {
  stop();
  if (firstExit.source === "vite") console.error("Vite 开发服务已退出，正在关闭桌面应用。");
  process.exit(firstExit.code ?? 1);
}
