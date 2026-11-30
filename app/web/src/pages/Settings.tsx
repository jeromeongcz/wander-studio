import { WorkflowSettingsPanel } from '../WorkflowControls';
import { useState } from 'react';
import { Tabs } from '../ui';
import { AiProviderTab } from './settings/AiProviderTab';
import { TemplatesTab } from './settings/TemplatesTab';
import { JobsTab } from './settings/JobsTab';
import { SystemTab } from './settings/SystemTab';
import { ProvidersTab } from './settings/ProvidersTab';
import { LanguagesTab } from './settings/LanguagesTab';
import { VoicesTab } from './settings/VoicesTab';

/** Settings: one tab per area; each tab lives in pages/settings/ and owns its own data and state. */
export function SettingsPage() {
  const [tab, setTab] = useState<'jobs' | 'system' | 'voices' | 'languages' | 'providers' | 'templates' | 'ai-provider'>('ai-provider');
  return (
    <>
      <div style={{ paddingBlock: 24 }}>
        <h1 style={{ marginBottom: 16 }}>Settings</h1>
        <Tabs
          items={[
            { id: 'ai-provider', label: 'AI Provider' },
            { id: 'templates', label: 'Templates' },
            { id: 'jobs', label: 'Jobs' },
            { id: 'system', label: 'System' },
            { id: 'providers', label: 'Providers' },
            { id: 'languages', label: 'Languages' },
            { id: 'voices', label: 'Voices' },
          ]}
          value={tab}
          onChange={setTab}
        />

        {tab === 'ai-provider' && <><AiProviderTab /><WorkflowSettingsPanel /></>}
        {tab === 'templates' && <TemplatesTab />}
        {tab === 'jobs' && <JobsTab />}
        {tab === 'system' && <SystemTab />}
        {tab === 'providers' && <ProvidersTab />}
        {tab === 'languages' && <LanguagesTab />}
        {tab === 'voices' && <VoicesTab />}
      </div>
    </>
  );
}
