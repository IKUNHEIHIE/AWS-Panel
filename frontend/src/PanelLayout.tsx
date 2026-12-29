import type { ComponentProps } from 'react';
import { PageContainer, ProLayout } from '@ant-design/pro-components';

export default function PanelLayout({ pageTitle, children, ...props }:
  ComponentProps<typeof ProLayout> & { pageTitle: string }) {
  return (
    <ProLayout {...props}>
      <PageContainer header={{ title: pageTitle, breadcrumb: {} }}>{children}</PageContainer>
    </ProLayout>
  );
}
