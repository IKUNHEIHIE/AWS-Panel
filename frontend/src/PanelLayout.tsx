import type { ComponentProps } from 'react';
import { PageContainer, ProLayout } from '@ant-design/pro-components';

// Route names are already localized by App. Avoid a second locale lookup
// which assumes that browser storage is accessible.
const menuLabel: ComponentProps<typeof ProLayout>['formatMessage'] =
  ({ defaultMessage, id }) => defaultMessage ?? id ?? '';

export default function PanelLayout({ pageTitle, children, ...props }:
  ComponentProps<typeof ProLayout> & { pageTitle: string }) {
  return (
    <ProLayout formatMessage={menuLabel} {...props}>
      <PageContainer header={{ title: pageTitle, breadcrumb: {} }}>{children}</PageContainer>
    </ProLayout>
  );
}
