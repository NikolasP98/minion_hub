import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import adapterNode from '@sveltejs/adapter-node';

function replaceOnce(source, target, replacement) {
  const index = source.indexOf(target);
  if (index < 0 || source.indexOf(target, index + target.length) >= 0) {
    throw new Error(`Instagram QA writer seam changed: ${target}`);
  }
  return source.slice(0, index) + replacement + source.slice(index + target.length);
}

/** The disposable build keeps the normal Hub runtime and installs its own HTTP writer seam. */
export function instagramQaAdapter() {
  const base = adapterNode();
  return {
    ...base,
    name: 'minion-instagram-qa-node',
    async adapt(builder) {
      await base.adapt({
        ...builder,
        copy(from, to, options) {
          const copied = builder.copy(from, to, options);
          if (to !== `${builder.getBuildDirectory('adapter-node')}/entries`) return copied;
          const handler = join(to, 'handler.js');
          let code = readFileSync(handler, 'utf8');
          code = replaceOnce(
            code,
            'const response = await server.respond(request, {',
            'const platform = { req, instagramWriter: { output: res } };\n\tconst response = await server.respond(request, {',
          );
          code = replaceOnce(code, 'platform: { req },', 'platform,');
          code = replaceOnce(
            code,
            'await setResponse(res, response);',
            'if (platform.instagramWriter.write) await platform.instagramWriter.write(response);\n\telse await setResponse(res, response);',
          );
          writeFileSync(handler, code);
          return copied;
        },
      });
    },
  };
}
