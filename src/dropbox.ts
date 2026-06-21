import { Dropbox } from 'dropbox';

export type DropboxCredentials = {
  accessToken: string;
};

export type UploadedFile = {
  path: string;
  name: string;
  id: string;
  size?: number;
  sharedLink?: string | null;
};

export type FolderEntry = {
  name: string;
  path: string;
  id: string;
  type: 'file' | 'folder';
  size?: number;
};

export type SearchResult = {
  name: string;
  path: string;
  id: string;
  type: 'file' | 'folder';
};

export type SharedLink = {
  path: string;
  url: string;
};

function dropboxErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const dropboxError = error as Error & { error?: { error_summary?: string } };
    const summary = dropboxError.error?.error_summary;
    return summary ? `${error.message}: ${summary}` : error.message;
  }
  return String(error);
}

function normalizeDropboxPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function joinDropboxPath(folderPath: string | undefined, fileName: string): string {
  const name = fileName.trim();
  if (!folderPath?.trim()) return normalizeDropboxPath(name);

  const folder = normalizeDropboxPath(folderPath);
  return `${folder}/${name.replace(/^\//, '')}`;
}

export class DropboxClient {
  private dbx: Dropbox;

  constructor(credentials: DropboxCredentials) {
    this.dbx = new Dropbox({
      accessToken: credentials.accessToken,
    });
  }

  async uploadFile(args: {
    name: string;
    content: Buffer;
    folderPath?: string;
  }): Promise<UploadedFile> {
    try {
      const path = joinDropboxPath(args.folderPath, args.name);
      const response = await this.dbx.filesUpload({
        path,
        contents: args.content,
        mode: { '.tag': 'add' },
        autorename: true,
      });

      const metadata = response.result;
      return {
        path: metadata.path_display ?? path,
        name: metadata.name,
        id: metadata.id,
        size: metadata.size,
      };
    } catch (error) {
      throw new Error(`Failed to upload file: ${dropboxErrorMessage(error)}`);
    }
  }

  async listFolder(path?: string): Promise<FolderEntry[]> {
    try {
      const response = await this.dbx.filesListFolder({
        path: normalizeDropboxPath(path ?? ''),
        limit: 100,
      });

      return response.result.entries
        .filter((entry) => entry['.tag'] === 'file' || entry['.tag'] === 'folder')
        .map((entry) => ({
          name: entry.name,
          path: entry.path_display ?? entry.name,
          id: entry.id,
          type: entry['.tag'] === 'folder' ? ('folder' as const) : ('file' as const),
          size: entry['.tag'] === 'file' ? entry.size : undefined,
        }));
    } catch (error) {
      throw new Error(`Failed to list folder: ${dropboxErrorMessage(error)}`);
    }
  }

  async search(query: string, path?: string): Promise<SearchResult[]> {
    try {
      const options: { path?: string } = {};
      if (path?.trim()) {
        options.path = normalizeDropboxPath(path);
      }

      const response = await this.dbx.filesSearchV2({
        query: query.trim(),
        options,
      });

      return response.result.matches.flatMap((match) => {
        if (match.metadata['.tag'] !== 'metadata') return [];

        const entry = match.metadata.metadata;
        if (entry['.tag'] === 'deleted') return [];

        return [
          {
            name: entry.name,
            path: entry.path_display ?? entry.name,
            id: entry.id,
            type: entry['.tag'] === 'folder' ? ('folder' as const) : ('file' as const),
          },
        ];
      });
    } catch (error) {
      throw new Error(`Failed to search files: ${dropboxErrorMessage(error)}`);
    }
  }

  async createFolder(path: string): Promise<FolderEntry> {
    try {
      const normalizedPath = normalizeDropboxPath(path);
      const response = await this.dbx.filesCreateFolderV2({
        path: normalizedPath,
        autorename: false,
      });

      const metadata = response.result.metadata;
      return {
        name: metadata.name,
        path: metadata.path_display ?? normalizedPath,
        id: metadata.id,
        type: 'folder',
      };
    } catch (error) {
      throw new Error(`Failed to create folder: ${dropboxErrorMessage(error)}`);
    }
  }

  async createSharedLink(path: string): Promise<SharedLink> {
    try {
      const normalizedPath = normalizeDropboxPath(path);
      const response = await this.dbx.sharingCreateSharedLinkWithSettings({
        path: normalizedPath,
      });

      return {
        path: normalizedPath,
        url: response.result.url,
      };
    } catch (error) {
      throw new Error(`Failed to create shared link: ${dropboxErrorMessage(error)}`);
    }
  }
}

/** Strip a data-URL prefix so uploads receive raw base64. */
export function stripDataUrlBase64(content: string): string {
  const trimmed = content.trim();
  const match = /^data:[^;]+;base64,(.+)$/s.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function decodeFileContent(content: string): Buffer {
  return Buffer.from(stripDataUrlBase64(content), 'base64');
}
