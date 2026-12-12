import {randomUUID} from 'crypto';
import fs from 'fs';
import mime from 'mime-types';
import path from 'path';
import {pipeline} from 'stream';
import {Plugin} from 'vite';
import {openInExplorer} from '../openInExplorer';

interface ExporterPluginConfig {
  outputPath: string;
}

export function exporterPlugin({outputPath}: ExporterPluginConfig): Plugin {
  return {
    name: 'motion-canvas:exporter',

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/__open-output-path') {
          if (!fs.existsSync(outputPath)) {
            fs.mkdirSync(outputPath, {recursive: true});
          }
          openInExplorer(outputPath);
          res.end();
          return;
        }

        next();
      });

      // Frames of an image sequence. The body of the request is the encoded
      // file, written to the disk as it arrives.
      server.middlewares.use('/__export-frame', (req, res, next) => {
        if (req.method !== 'POST') {
          next();
          return;
        }

        const fail = (status: number, message: string) => {
          // Let the rest of the upload through, or the browser keeps waiting.
          req.resume();
          res.statusCode = status;
          res.end(message);
        };

        // Browsers tell where a request comes from. Other websites have no
        // business writing files here.
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin') {
          fail(403, 'Frames can only be exported by the editor.');
          return;
        }

        let outputFilePath: string;
        try {
          const query = new URL(req.url ?? '', 'http://localhost').searchParams;
          outputFilePath = prepareOutputFile(
            outputPath,
            query.getAll('dir'),
            query.get('name') ?? '',
            query.get('mimeType') ?? '',
          );
        } catch (e: any) {
          fail(400, e.message);
          return;
        }

        // An upload can break off halfway, when the page is closed for
        // instance. The file only gets its name once it's complete, so that
        // half a frame never replaces a good one. The temporary name is
        // unique in case two renders write the same frame at the same time.
        const partialFilePath = `${outputFilePath}.${randomUUID()}.part`;
        const discard = (message: string) => {
          fs.rm(partialFilePath, {force: true}, () => fail(500, message));
        };
        pipeline(req, fs.createWriteStream(partialFilePath), error => {
          if (error) {
            discard(error.message);
            return;
          }
          fs.rename(partialFilePath, outputFilePath, renameError => {
            if (renameError) {
              discard(renameError.message);
            } else {
              res.end();
            }
          });
        });
      });

      server.ws.on(
        'motion-canvas:export',
        async ({data, frame, name, subDirectories, mimeType}, client) => {
          const outputFilePath = prepareOutputFile(
            outputPath,
            subDirectories,
            name,
            mimeType,
          );

          const base64Data = data.slice(data.indexOf(',') + 1);
          await writeBase64(outputFilePath, base64Data);
          client.send('motion-canvas:export-ack', {frame});
        },
      );
    },
  };
}

/**
 * Get the path of an exported file and make sure its directory exists.
 */
function prepareOutputFile(
  outputPath: string,
  subDirectories: string[],
  name: string,
  mimeType: string,
): string {
  const extension = mime.extension(mimeType);
  if (!name || !extension) {
    throw new Error('The name or the type of the exported file is missing.');
  }

  const outputFilePath = path.join(
    outputPath,
    ...subDirectories,
    `${name}.${extension}`,
  );
  const relative = path.relative(outputPath, outputFilePath);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('The exported file is outside of the output directory.');
  }

  const outputDirectory = path.dirname(outputFilePath);
  if (!fs.existsSync(outputDirectory)) {
    fs.mkdirSync(outputDirectory, {recursive: true});
  }

  return outputFilePath;
}

function writeBase64(filePath: string, base64: string) {
  return new Promise((resolve, reject) => {
    fs.createWriteStream(filePath)
      .on('finish', resolve)
      .on('error', reject)
      .end(Buffer.from(base64, 'base64'));
  });
}
