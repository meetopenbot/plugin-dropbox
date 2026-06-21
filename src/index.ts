import {
  definePlugin,
  shouldHandleInvoke,
  agentOutput,
  type ToolActionEvent,
  type PluginHandlerContext,
} from '@meetopenbot/plugin-sdk';
import { generateText, stepCountIs, tool, zodSchema } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import {
  DropboxClient,
  decodeFileContent,
  type DropboxCredentials,
} from './dropbox.js';
import { runBash } from './bash.js';
import { DROPBOX_SETUP_FORM_KIND, setupCredentialsFormWidget } from './ui.js';

type PluginConfig = {
  dropboxAccessToken?: string;
  openaiApiKey?: string;
};

const uploadFileInputSchema = z.object({
  name: z.string().min(1).describe('File name with extension (e.g. report.pdf)'),
  content: z
    .string()
    .optional()
    .describe('File content as base64 or a data URL. Omit if using workspacePath.'),
  workspacePath: z
    .string()
    .optional()
    .describe('Path to a file in the OpenBot workspace channel (relative path).'),
  folderPath: z
    .string()
    .optional()
    .describe('Optional Dropbox folder path to upload into (e.g. /Documents)'),
});

const listFolderInputSchema = z.object({
  path: z
    .string()
    .optional()
    .describe('Dropbox folder path to list. Omit or use empty string for root.'),
});

const searchInputSchema = z.object({
  query: z.string().min(1).describe('Search query for file or folder names'),
  path: z
    .string()
    .optional()
    .describe('Optional folder path to limit search scope'),
});

const createFolderInputSchema = z.object({
  path: z.string().min(1).describe('Full Dropbox path for the new folder (e.g. /Projects/new-folder)'),
});

const createSharedLinkInputSchema = z.object({
  path: z.string().min(1).describe('Dropbox path of the file or folder to share'),
});

const bashInputSchema = z.object({
  command: z
    .string()
    .min(1)
    .describe('Shell command to run in the channel workspace cwd (e.g. ls, find . -name "*.mp4")'),
});

type UploadFileInput = z.infer<typeof uploadFileInputSchema>;
type ListFolderInput = z.infer<typeof listFolderInputSchema>;
type SearchInput = z.infer<typeof searchInputSchema>;
type CreateFolderInput = z.infer<typeof createFolderInputSchema>;
type CreateSharedLinkInput = z.infer<typeof createSharedLinkInputSchema>;
type BashInput = z.infer<typeof bashInputSchema>;

function varValue(
  variables: Record<string, string | { value: string; secret: boolean }>,
  key: string,
): string | undefined {
  const value = variables[key];
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : value.value;
}

function resolveCredentials(
  config: PluginConfig,
  variables: Record<string, string | { value: string; secret: boolean }>,
): {
  dropboxAccessToken?: string;
  openaiApiKey?: string;
} {
  return {
    dropboxAccessToken:
      config.dropboxAccessToken ||
      process.env.DROPBOX_ACCESS_TOKEN ||
      varValue(variables, 'DROPBOX_ACCESS_TOKEN'),
    openaiApiKey:
      config.openaiApiKey || process.env.OPENAI_API_KEY || varValue(variables, 'OPENAI_API_KEY'),
  };
}

function isSetupFormSubmit(event: {
  data: { actionId: string; values?: Record<string, unknown>; metadata?: Record<string, unknown> };
}): boolean {
  if (event.data.actionId !== 'submit') return false;
  if (event.data.metadata?.kind === DROPBOX_SETUP_FORM_KIND) return true;
  const values = event.data.values;
  if (!values) return false;
  const keys = Object.keys(values);
  return keys.some((key) => key.startsWith('dropbox') || key === 'openaiApiKey');
}

function getDropboxClient(credentials: DropboxCredentials): DropboxClient {
  return new DropboxClient(credentials);
}

async function resolveUploadBuffer(
  input: UploadFileInput,
  channelId: string | undefined,
  readWorkspaceFile: (path: string) => Promise<string>,
): Promise<Buffer> {
  if (input.workspacePath?.trim()) {
    if (!channelId) {
      throw new Error('Workspace uploads require an active channel context');
    }
    const workspacePath = input.workspacePath.trim().replace(/^\.\//, '');
    const workspaceContent = await readWorkspaceFile(workspacePath);
    return decodeFileContent(workspaceContent);
  }

  if (input.content?.trim()) {
    return decodeFileContent(input.content);
  }

  throw new Error('Provide either content (base64/data URL) or workspacePath');
}

export default definePlugin({
  id: 'dropbox',
  name: 'Dropbox',
  description: 'Upload, browse, search, and share files in Dropbox',
  configSchema: {
    type: 'object',
    properties: {
      dropboxAccessToken: {
        type: 'string',
        description: 'Dropbox access token (generate in App Console → OAuth 2 → Generate)',
        format: 'password',
      },
      openaiApiKey: {
        type: 'string',
        description: 'OpenAI API Key (optional if provided via environment)',
        format: 'password',
      },
    },
    required: [],
  },
  toolDefinitions: {
    upload_file: {
      description: 'Upload a file to Dropbox',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'File name with extension' },
          content: { type: 'string', description: 'Base64 or data URL file content' },
          workspacePath: { type: 'string', description: 'Workspace-relative file path' },
          folderPath: { type: 'string', description: 'Destination folder path' },
        },
        required: ['name'],
      },
    },
    list_folder: {
      description: 'List files and folders in a Dropbox path',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder path (empty for root)' },
        },
      },
    },
    search: {
      description: 'Search for files and folders in Dropbox',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          path: { type: 'string', description: 'Optional folder scope' },
        },
        required: ['query'],
      },
    },
    create_folder: {
      description: 'Create a new folder in Dropbox',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path for the new folder' },
        },
        required: ['path'],
      },
    },
    create_shared_link: {
      description: 'Create a shared link for a Dropbox file or folder',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path of the file or folder to share' },
        },
        required: ['path'],
      },
    },
    bash: {
      description: 'Run a shell command in the channel workspace cwd to discover files',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run' },
        },
        required: ['command'],
      },
    },
  },
  factory: (context) => {
    const config = context.config as PluginConfig;

    const getCredentials = async () => {
      const variables = await context.storage.getVariables();
      return resolveCredentials(config, variables);
    };

    const requireDropboxCredentials = async () => {
      const credentials = await getCredentials();
      const missing = {
        needsAccessToken: !credentials.dropboxAccessToken,
        needsOpenAI: !credentials.openaiApiKey,
      };

      if (missing.needsAccessToken) {
        return { error: 'missing-dropbox' as const, credentials, missing };
      }

      return {
        dropbox: getDropboxClient({
          accessToken: credentials.dropboxAccessToken!,
        }),
        credentials,
        missing,
      };
    };

    const readWorkspaceFile = async (channelId: string, path: string) => {
      return context.storage.readFile({ channelId, path });
    };

    const getWorkspaceCwd = async (channelId: string | undefined) => {
      if (channelId) {
        try {
          const channelDetails = await context.storage.getChannelDetails({ channelId });
          if (channelDetails.cwd) return channelDetails.cwd;
        } catch {
          // fall back to process.cwd()
        }
      }
      return process.cwd();
    };

    const runBashInWorkspace = async (channelId: string | undefined, input: BashInput) => {
      const cwd = await getWorkspaceCwd(channelId);
      return runBash(input.command, cwd);
    };

    const uploadFile = async (
      input: UploadFileInput,
      channelId: string | undefined,
      dropbox: DropboxClient,
    ) => {
      const buffer = await resolveUploadBuffer(input, channelId, (path) =>
        readWorkspaceFile(channelId!, path),
      );

      return dropbox.uploadFile({
        name: input.name,
        content: buffer,
        folderPath: input.folderPath,
      });
    };

    const actionResult = (
      toolName: string,
      event: ToolActionEvent,
      data: Record<string, unknown>,
    ) => ({
      type: `action:${toolName}:result` as const,
      data,
      meta: event.meta,
    });

    return (builder) => {
      builder.on('client:ui:widget:response', async function* (event) {
        const routedAgentId = event.meta?.agentId;
        if (typeof routedAgentId === 'string' && routedAgentId && routedAgentId !== context.agentId) {
          return;
        }
        if (!isSetupFormSubmit(event)) return;

        const values = event.data.values ?? {};
        const saveIfPresent = async (key: string, value: unknown) => {
          if (typeof value === 'string' && value.trim()) {
            await context.storage.createVariable({ key, value: value.trim(), secret: true });
          }
        };

        await saveIfPresent('DROPBOX_ACCESS_TOKEN', values.dropboxAccessToken);
        await saveIfPresent('OPENAI_API_KEY', values.openaiApiKey);

        const credentials = await getCredentials();
        const missing = {
          needsAccessToken: !credentials.dropboxAccessToken,
          needsOpenAI: !credentials.openaiApiKey,
        };

        if (missing.needsAccessToken || missing.needsOpenAI) {
          yield setupCredentialsFormWidget({
            agentId: context.agentId,
            threadId: event.meta?.threadId,
            ...missing,
          });
          yield agentOutput({
            agentId: context.agentId,
            content: 'Saved what you entered. Fill any remaining fields above to finish setup.',
            threadId: event.meta?.threadId,
          });
          return;
        }

        yield agentOutput({
          agentId: context.agentId,
          content: 'Dropbox credentials saved. You can now upload, browse, search, and share files.',
          threadId: event.meta?.threadId,
        });
      });

      builder.on('agent:invoke', async function* (event, ctx: PluginHandlerContext) {
        if (!shouldHandleInvoke(event, context.agentId)) return;

        const threadId = event.meta?.threadId ?? ctx.state.threadId;
        const channelId = ctx.state.channelId;
        const userMessage = (event.data?.content ?? '').trim();
        if (!userMessage) return;

        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield agentOutput({
            agentId: context.agentId,
            content:
              'I need a Dropbox access token. In the Dropbox App Console, open your app, go to OAuth 2, click Generate, and paste the token below.',
            threadId,
          });
          yield setupCredentialsFormWidget({
            agentId: context.agentId,
            threadId,
            ...auth.missing,
          });
          return;
        }

        if (!auth.credentials.openaiApiKey) {
          yield agentOutput({
            agentId: context.agentId,
            content: 'I need an OpenAI API key to interpret your requests.',
            threadId,
          });
          yield setupCredentialsFormWidget({
            agentId: context.agentId,
            threadId,
            needsOpenAI: true,
          });
          return;
        }

        const openai = createOpenAI({ apiKey: auth.credentials.openaiApiKey });

        try {
          const result = await generateText({
            model: openai('gpt-4o'),
            stopWhen: stepCountIs(8),
            system: `You are a Dropbox assistant. You can upload files, list folders, search, create folders, and create shared links.
- Use bash to discover files in the channel workspace cwd before upload (e.g. pwd, ls, find . -name "*.mp4" -not -path "./node_modules/*").
- Use upload_file with workspacePath as a path relative to the workspace cwd (from bash output). Provide the Dropbox destination name separately.
- Use list_folder to browse Dropbox paths. Omit path or use empty string for the Dropbox root.
- Use search to find files by name or content in Dropbox.
- Use create_folder to make a new folder at a full path like /Projects/new-folder.
- Use create_shared_link to get a shareable URL for a file or folder path.
- Dropbox paths start with / (e.g. /Documents/report.pdf). Root is empty string or /.
- Be concise. After uploads or shared links, share the path and URL when available.`,
            prompt: userMessage,
            tools: {
              upload_file: tool({
                description: 'Upload a file to Dropbox',
                inputSchema: zodSchema(uploadFileInputSchema),
                execute: async (input: UploadFileInput) => {
                  return uploadFile(input, channelId, auth.dropbox);
                },
              }),
              list_folder: tool({
                description: 'List files and folders in a Dropbox path',
                inputSchema: zodSchema(listFolderInputSchema),
                execute: async (input: ListFolderInput) => {
                  return auth.dropbox.listFolder(input.path);
                },
              }),
              search: tool({
                description: 'Search for files and folders in Dropbox',
                inputSchema: zodSchema(searchInputSchema),
                execute: async (input: SearchInput) => {
                  return auth.dropbox.search(input.query, input.path);
                },
              }),
              create_folder: tool({
                description: 'Create a new folder in Dropbox',
                inputSchema: zodSchema(createFolderInputSchema),
                execute: async (input: CreateFolderInput) => {
                  return auth.dropbox.createFolder(input.path);
                },
              }),
              create_shared_link: tool({
                description: 'Create a shared link for a Dropbox file or folder',
                inputSchema: zodSchema(createSharedLinkInputSchema),
                execute: async (input: CreateSharedLinkInput) => {
                  return auth.dropbox.createSharedLink(input.path);
                },
              }),
              bash: tool({
                description: 'Run a shell command in the channel workspace cwd to discover files',
                inputSchema: zodSchema(bashInputSchema),
                execute: async (input: BashInput) => {
                  return runBashInWorkspace(channelId, input);
                },
              }),
            },
          });

          if (result.text.trim()) {
            yield agentOutput({
              agentId: context.agentId,
              content: result.text,
              threadId,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield agentOutput({
            agentId: context.agentId,
            content: `I encountered an error: ${message}`,
            threadId,
          });
        }
      });

      builder.on('action:bash', async function* (event: ToolActionEvent) {
        const input = (event.data ?? {}) as BashInput;
        const channelId =
          typeof event.meta?.channelId === 'string' ? event.meta.channelId : undefined;

        try {
          const result = await runBashInWorkspace(channelId, input);
          const truncatedLabel = result.truncated ? ' Output truncated.' : '';
          yield actionResult('bash', event, {
            ...result,
            output: `Exit ${result.exitCode}.${truncatedLabel}`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('bash', event, {
            error: message,
            output: `Failed to run command: ${message}`,
          });
        }
      });

      builder.on('action:upload_file', async function* (event: ToolActionEvent) {
        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield actionResult('upload_file', event, {
            error: 'Missing Dropbox access token',
            output: 'Missing Dropbox access token. Generate one in the App Console and paste it in setup.',
          });
          return;
        }

        const input = (event.data ?? {}) as UploadFileInput;
        const channelId =
          typeof event.meta?.channelId === 'string' ? event.meta.channelId : undefined;

        try {
          const file = await uploadFile(input, channelId, auth.dropbox);
          yield actionResult('upload_file', event, {
            ...file,
            output: `Uploaded "${file.name}" to Dropbox at ${file.path}.`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('upload_file', event, {
            error: message,
            output: `Failed to upload file: ${message}`,
          });
        }
      });

      builder.on('action:list_folder', async function* (event: ToolActionEvent) {
        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield actionResult('list_folder', event, {
            error: 'Missing Dropbox access token',
            output: 'Missing Dropbox access token. Generate one in the App Console and paste it in setup.',
          });
          return;
        }

        const input = (event.data ?? {}) as ListFolderInput;

        try {
          const entries = await auth.dropbox.listFolder(input.path);
          const pathLabel = input.path?.trim() ? input.path : 'root';
          yield actionResult('list_folder', event, {
            entries,
            output: `Listed ${entries.length} item(s) in ${pathLabel}.`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('list_folder', event, {
            error: message,
            output: `Failed to list folder: ${message}`,
          });
        }
      });

      builder.on('action:search', async function* (event: ToolActionEvent) {
        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield actionResult('search', event, {
            error: 'Missing Dropbox access token',
            output: 'Missing Dropbox access token. Generate one in the App Console and paste it in setup.',
          });
          return;
        }

        const input = (event.data ?? {}) as SearchInput;

        try {
          const results = await auth.dropbox.search(input.query, input.path);
          yield actionResult('search', event, {
            results,
            output: `Found ${results.length} result(s) for "${input.query}".`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('search', event, {
            error: message,
            output: `Failed to search: ${message}`,
          });
        }
      });

      builder.on('action:create_folder', async function* (event: ToolActionEvent) {
        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield actionResult('create_folder', event, {
            error: 'Missing Dropbox access token',
            output: 'Missing Dropbox access token. Generate one in the App Console and paste it in setup.',
          });
          return;
        }

        const input = (event.data ?? {}) as CreateFolderInput;

        try {
          const folder = await auth.dropbox.createFolder(input.path);
          yield actionResult('create_folder', event, {
            ...folder,
            output: `Created folder at ${folder.path}.`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('create_folder', event, {
            error: message,
            output: `Failed to create folder: ${message}`,
          });
        }
      });

      builder.on('action:create_shared_link', async function* (event: ToolActionEvent) {
        const auth = await requireDropboxCredentials();
        if ('error' in auth) {
          yield actionResult('create_shared_link', event, {
            error: 'Missing Dropbox access token',
            output: 'Missing Dropbox access token. Generate one in the App Console and paste it in setup.',
          });
          return;
        }

        const input = (event.data ?? {}) as CreateSharedLinkInput;

        try {
          const link = await auth.dropbox.createSharedLink(input.path);
          yield actionResult('create_shared_link', event, {
            ...link,
            output: `Shared link for ${link.path}: ${link.url}`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          yield actionResult('create_shared_link', event, {
            error: message,
            output: `Failed to create shared link: ${message}`,
          });
        }
      });
    };
  },
});
