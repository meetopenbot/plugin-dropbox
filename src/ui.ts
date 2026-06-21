import { uiWidget } from '@meetopenbot/plugin-sdk';

export const DROPBOX_SETUP_FORM_KIND = 'dropbox-setup-form';

export function setupCredentialsFormWidget(args: {
  agentId: string;
  threadId?: string;
  needsAccessToken?: boolean;
  needsOpenAI?: boolean;
}) {
  const fields = [];

  if (args.needsAccessToken) {
    fields.push({
      id: 'dropboxAccessToken',
      label: 'Dropbox Access Token',
      type: 'text' as const,
      placeholder: 'sl.B...',
      required: true,
    });
  }

  if (args.needsOpenAI) {
    fields.push({
      id: 'openaiApiKey',
      label: 'OpenAI API Key',
      type: 'text' as const,
      placeholder: 'sk-...',
      required: true,
    });
  }

  return uiWidget({
    agentId: args.agentId,
    threadId: args.threadId,
    widget: {
      kind: 'form',
      widgetId: `dropbox-setup-${Date.now()}`,
      title: 'Dropbox Setup',
      description:
        'Open the Dropbox App Console (dropbox.com/developers/apps), select your app, scroll to OAuth 2, and click Generate to create an access token for your account. Paste it below.',
      fields,
      submitLabel: 'Save Credentials',
      metadata: {
        kind: DROPBOX_SETUP_FORM_KIND,
      },
    },
  });
}
