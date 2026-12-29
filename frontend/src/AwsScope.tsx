import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { createAwsApi } from './api';

const AwsApi = createContext<ReturnType<typeof createAwsApi> | null>(null);

export function AwsScope({ id, children }: { id?: string; children: ReactNode }) {
  const client = useMemo(() => createAwsApi(id), [id]);
  // Switching identities also discards stateful dialogs, credentials and row selections.
  return <AwsApi.Provider key={id ?? ''} value={client}>{children}</AwsApi.Provider>;
}

export function useAwsApi() {
  const client = useContext(AwsApi);
  if (!client) throw new Error('Missing AWS account scope');
  return client;
}
