import { createHash } from "node:crypto";
import { join } from "node:path";

const DIR = join(import.meta.dir, "../ui");

export type UiPage = { html: string; csp: string };

let built: Promise<UiPage> | undefined;

/**
 * Web UI のページ (apps/hub/ui)。最初に求められたときに 1 度だけ束ねる。center は repo から bun で動くので、
 * 前もって作る手順は要らない。
 *
 * script も style も 1 枚の HTML に入れる。別の path で返すと、token 無しで返す所が `/ui` の他に増える。script は
 * ページに 1 つだけで、CSP はその hash だけを許す。token は人が入力欄に入れ、ページには埋め込まない
 */
export function uiPage(): Promise<UiPage> {
  built ??= build().catch((e) => {
    // 次の要求でもう一度作る。失敗を覚えると、center を起動し直すまでページが出ない
    built = undefined;
    throw e;
  });
  return built;
}

async function build(): Promise<UiPage> {
  const out = await Bun.build({
    entrypoints: [join(DIR, "main.tsx")],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  // HTML の中では `</script` が script を閉じ、`<!--` がその後の `<script` の読み方を変える
  const script = (await out.outputs[0]!.text()).replace(/<(?=\/script|!--)/gi, "\\x3c");
  const style = await Bun.file(join(DIR, "style.css")).text();
  const hash = createHash("sha256").update(script).digest("base64");
  return {
    html: `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ccx のセッション</title>
<style>${style}</style>
</head>
<body>
<div id="root"></div>
<script>${script}</script>
</body>
</html>
`,
    csp: `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}
