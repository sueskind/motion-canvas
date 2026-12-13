import path from 'path';
import {Plugin, ResolvedConfig} from 'vite';
import {ProjectData} from '../plugins';

interface HeadlessPluginConfig {
  projects: ProjectData[];
}

const ROUTE = '/__headless/';
const VIRTUAL_ID = 'virtual:headless';
const RESOLVED_ID = '\0' + VIRTUAL_ID;

/**
 * Serves every project as a page without a user interface.
 *
 * @remarks
 * `/__headless/<project url>` loads the project and nothing else, and leaves
 * it on `window.__mcProject` for whoever opened the page to drive, usually
 * with the `Headless` class of the core. If the project fails to load,
 * `window.__mcError` holds the reason instead.
 *
 * With `?scene=<file>` the project consists of that one scene file, which
 * does not have to be listed in the project: its settings, variables and
 * plugins are the project's, its only scene is the file's.
 */
export function headlessPlugin({projects}: HeadlessPluginConfig): Plugin {
  let config: ResolvedConfig;
  const lookup = new Map<string, ProjectData>();
  for (const project of projects) {
    lookup.set(project.url, project);
  }

  return {
    name: 'motion-canvas:headless',

    configResolved(resolvedConfig) {
      config = resolvedConfig;
    },

    resolveId(id) {
      if (id.startsWith(VIRTUAL_ID)) {
        return '\0' + id;
      }
    },

    load(id) {
      if (!id.startsWith(RESOLVED_ID)) return;
      const params = new URLSearchParams(id.slice(id.indexOf('?') + 1));
      const project = lookup.get(params.get('project') ?? '');
      if (!project) return;

      let source = `/${project.filePath.replace(/^\.?\//, '')}?project`;
      const scene = params.get('only');
      if (scene) {
        const file = path.posix.resolve(config.root, scene);
        source += `&only=${encodeURIComponent(file)}`;
      }

      /* language=typescript */
      return `\
try {
  window.__mcProject = (await import(${JSON.stringify(source)})).default;
} catch (error) {
  window.__mcError = {
    message: String(error?.message ?? error),
    stack: error?.stack ?? null,
  };
}
`;
    },

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith(ROUTE)) {
          next();
          return;
        }

        const url = new URL(req.url, `http://${req.headers.host}`);
        const name = decodeURIComponent(url.pathname.slice(ROUTE.length));
        if (!lookup.has(name)) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain');
          res.end(`No project "${name}".`);
          return;
        }

        const params = new URLSearchParams({project: name});
        // Not under the name `scene`: a module with that in its query is
        // taken for a scene file.
        const scene = url.searchParams.get('scene');
        if (scene) params.set('only', scene);
        res.setHeader('Content-Type', 'text/html');
        res.end(`\
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${name}</title>
  </head>
  <body>
    <script type="module" src="/@id/__x00__${VIRTUAL_ID}?${params}"></script>
  </body>
</html>
`);
      });
    },
  };
}
