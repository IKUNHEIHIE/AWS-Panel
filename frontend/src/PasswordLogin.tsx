import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { LoginForm, ProFormText } from '@ant-design/pro-components';

export default function PasswordLogin({ lang, onFinish }: {
  lang: 'zh' | 'en';
  onFinish: (values: { username: string; password: string }) => Promise<boolean>;
}) {
  return (
    <LoginForm
      logo={<img src="/logo.svg" alt="AWS Panel" style={{ width: 44, height: 44, borderRadius: 11 }} />}
      title="AWS Panel"
      subTitle={
        lang === 'zh'
          ? '个人自托管 AWS 管理面板 · 管理员登录'
          : 'Self-Hosted AWS Panel · Admin Sign In'
      }
      submitter={{
        searchConfig: {
          submitText: lang === 'zh' ? '登录' : 'Sign In',
        },
      }}
      onFinish={onFinish}
    >
      <ProFormText
        name="username"
        fieldProps={{
          size: 'large',
          prefix: <UserOutlined />,
        }}
        placeholder={lang === 'zh' ? '管理员账号' : 'Admin Username'}
        rules={[{ required: true }]}
      />
      <ProFormText.Password
        name="password"
        fieldProps={{
          size: 'large',
          prefix: <LockOutlined />,
        }}
        placeholder={lang === 'zh' ? '管理员密码' : 'Admin Password'}
        rules={[{ required: true }]}
      />
    </LoginForm>
  );
}
