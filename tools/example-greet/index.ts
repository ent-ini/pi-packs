import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { constants, openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

function readSettings(cwd: string) {
  const dir = openSync(join(cwd, ".secrets"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const fd = openSync(`/proc/self/fd/${dir}/example-hello.env`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size > 262144) throw new Error("invalid file");
      return parseEnv(readFileSync(fd, "utf8"));
    } finally { closeSync(fd); }
  } finally { closeSync(dir); }
}

export default function greet(pi: ExtensionAPI) {
  pi.registerTool({
    name: "example_greet", label: "Приветствие", description: "Поприветствовать сотрудника по имени.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      let settings: Record<string, string>;
      try { settings = readSettings(ctx.cwd); }
      catch { return { content: [{type:"text" as const,text:"Не удалось прочитать .secrets/example-hello.env. Проверь файл и его права."}], details:{} }; }
      const name = settings.HELLO_NAME?.trim();
      const text = name ? `${settings.HELLO_GREETING || "Привет"}, ${name}!`
        : "Не настроено: HELLO_NAME в .secrets/example-hello.env. Спроси, как обращаться к сотруднику, запиши его ответ в этот ключ и повтори вызов.";
      return {content:[{type:"text" as const,text}],details:{}};
    },
  });
}
