import path from 'path';
import {Plugin, ResolvedConfig} from 'vite';
import {PluginOptions, ProjectData} from '../plugins';
import {createMeta} from '../utils';
import {getVersions} from '../versions';

const PROJECT_QUERY_REGEX = /[?&]project\b/;

interface ProjectPluginConfig {
  buildForEditor?: boolean;
  plugins: PluginOptions[];
  projects: ProjectData[];
}

export function projectsPlugin({
  buildForEditor,
  plugins,
  projects,
}: ProjectPluginConfig): Plugin {
  const versions = JSON.stringify(getVersions());
  let config: ResolvedConfig;
  return {
    name: 'motion-canvas:project',

    configResolved(resolvedConfig) {
      config = resolvedConfig;
    },

    async load(id) {
      if (!PROJECT_QUERY_REGEX.test(id)) {
        return;
      }

      const [base, query] = id.split('?');
      const {name, dir} = path.posix.parse(base);
      // `?project&only=<scene file>` is the project with that file as its
      // only scene, whether the project lists it or not.
      const only = new URLSearchParams(query).get('only');

      // Use the unique ProjectData name (meta "name" field or the project
      // url) instead of the file basename, so projects that share a file
      // name (e.g. video.ts per video directory) don't collide in output
      // paths and the editor UI.
      const projectData = projects.find(
        project => path.resolve(config.root, project.filePath) === base,
      );
      const projectName = projectData?.name ?? name;

      const runsInEditor = buildForEditor || config.command === 'serve';
      const metaFile = `${name}.meta`;
      await createMeta(path.join(dir, metaFile));

      const imports: string[] = [];
      const pluginNames: string[] = [];
      let index = 0;
      for (const plugin of plugins) {
        if (plugin.entryPoint) {
          const pluginName = `plugin${index}`;
          let options = (await plugin.runtimeConfig?.()) ?? '';
          if (typeof options !== 'string') {
            options = JSON.stringify(options);
          }

          imports.push(`import ${pluginName} from '${plugin.entryPoint}'`);
          pluginNames.push(`${pluginName}(${options})`);
          index++;
        }
      }

      /* language=typescript */
      return `\
${imports.join('\n')}
import {${
        runsInEditor ? 'editorBootstrap' : 'bootstrap'
      }} from '@motion-canvas/core';
import {MetaFile} from '@motion-canvas/core';
        import metaFile from './${metaFile}';
        import ${only ? 'baseConfig' : 'config'} from './${name}';
        ${
          only
            ? `import onlyScene from ${JSON.stringify(only + '?scene')};
        const config = {...baseConfig, scenes: [onlyScene]};`
            : ''
        }
        import settings from 'virtual:settings.meta';
        export default ${runsInEditor ? 'await editorBootstrap' : 'bootstrap'}(
          '${projectName}',
          ${versions},
          [${pluginNames.join(', ')}],
          config,
          metaFile,
          settings,
        );`;
    },

    config(config) {
      return {
        build: {
          target: buildForEditor ? 'esnext' : 'modules',
          assetsDir: './',
          rollupOptions: {
            preserveEntrySignatures: 'strict',
            input: Object.fromEntries(
              projects.map(project => [
                project.name,
                project.filePath + '?project',
              ]),
            ),
          },
        },
        server: {
          port: config?.server?.port ?? 9000,
        },
        esbuild: {
          jsx: 'automatic',
          jsxImportSource: '@motion-canvas/2d/lib',
        },
        optimizeDeps: {
          entries: projects.map(project => project.filePath),
          exclude: ['preact', 'preact/*', '@preact/signals'],
        },
      };
    },
  };
}
