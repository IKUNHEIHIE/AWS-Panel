import React from 'react';
import {
  GlobalOutlined,
  ReloadOutlined,
  StarFilled,
  StarOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { ProCard, ProTable } from '@ant-design/pro-components';
import {
  Alert,
  Badge,
  Button,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { QuotaItem, RegionStatusItem, RegionStatusesResponse } from '../../types';

interface Props {
  lang: 'zh' | 'en';
  isMobile: boolean;
  quotaCardRef: React.RefObject<HTMLDivElement>;
  quotaRegion: string;
  setQuotaRegion: (r: string) => void;
  quotaRegionSelectProps: Record<string, any>;
  quotaLoading: boolean;
  quotas: QuotaItem[];
  quotaOutdated: boolean;
  onCheckQuota: (region?: string) => void;
  regionStatuses: RegionStatusesResponse | null;
  regionStatusLoading: boolean;
  regionStatusFilter: 'all' | 'enabled' | 'disabled';
  setRegionStatusFilter: (v: 'all' | 'enabled' | 'disabled') => void;
  regionStatusSearch: string;
  setRegionStatusSearch: (v: string) => void;
  filteredRegionStatuses: RegionStatusItem[];
  regionActionBusy: string | null;
  onRefreshRegionStatuses: () => void;
  onToggleRegionOptIn: (code: string, op: 'enable' | 'disable') => void;
  onJumpToInstances: (code: string) => Promise<void>;
  isFavorite: (code: string) => boolean;
  toggleFavorite: (code: string) => void;
}

export const Ec2QuotaRegionsTab: React.FC<Props> = ({
  lang,
  isMobile,
  quotaCardRef,
  quotaRegion,
  setQuotaRegion,
  quotaRegionSelectProps,
  quotaLoading,
  quotas,
  quotaOutdated,
  onCheckQuota,
  regionStatuses,
  regionStatusLoading,
  regionStatusFilter,
  setRegionStatusFilter,
  regionStatusSearch,
  setRegionStatusSearch,
  filteredRegionStatuses,
  regionActionBusy,
  onRefreshRegionStatuses,
  onToggleRegionOptIn,
  onJumpToInstances,
  isFavorite,
  toggleFavorite,
}) => (
  <Space direction="vertical" size={16} style={{ width: '100%' }}>
    {/* 1. EC2 Service Quotas */}
    <div ref={quotaCardRef}>
      <ProCard
        bordered
        headerBordered
        size="small"
        title={lang === 'zh' ? 'EC2 配额测试' : 'EC2 Quota Check'}
        extra={quotas.length > 0 ? <Tag color="blue">{quotaRegion}</Tag> : null}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space wrap>
            <Select
              {...quotaRegionSelectProps}
              value={quotaRegion}
              onChange={setQuotaRegion}
              loading={regionStatusLoading && !regionStatuses}
              style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
            />
            <Button
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={quotaLoading}
              onClick={() => onCheckQuota()}
            >
              {lang === 'zh' ? '测试配额' : 'Check Quota'}
            </Button>
          </Space>
          {quotaOutdated && (
            <Alert showIcon type="warning" message={lang === 'zh'
              ? '旧版 GPU 配额名称与代码可能不一致，请点击「测试配额」重新查询。'
              : 'Older GPU quota labels may be incorrect. Click Check Quota to refresh.'} />
          )}
          <ProTable<QuotaItem>
            rowKey="code"
            size="small"
            scroll={{ x: 'max-content' }}
            search={false}
            options={false}
            pagination={false}
            loading={quotaLoading}
            dataSource={quotas}
            locale={{
              emptyText:
                lang === 'zh'
                  ? '请选择区域并点击「测试配额」，或在下方地区列表中点击「查配额」'
                  : 'Select a region and click Check Quota, or click Check Quota from the region list below',
            }}
            columns={[
              {
                title: 'Code',
                dataIndex: 'code',
                width: 130,
                render: (_, r) => <Typography.Text code>{r.code}</Typography.Text>,
              },
              { title: lang === 'zh' ? '配额名称' : 'Quota Name', dataIndex: 'name' },
              {
                title: lang === 'zh' ? '配额值' : 'Value',
                dataIndex: 'value',
                width: 120,
                render: (_, r) =>
                  r.value !== null ? (
                    <Tag color={r.value >= 32 ? 'green' : r.value > 0 ? 'blue' : 'red'}>
                      {r.value}
                    </Tag>
                  ) : (
                    <Tooltip title={r.error}>
                      <Tag color="red">N/A</Tag>
                    </Tooltip>
                  ),
              },
              { title: lang === 'zh' ? '单位' : 'Unit', dataIndex: 'unit', width: 120 },
            ]}
          />
        </Space>
      </ProCard>
    </div>

    {/* 2. AWS Region Opt-In Management */}
    <ProCard
      bordered
      headerBordered
      size="small"
      title={
        <Space size={8}>
          <GlobalOutlined />
          <span>{lang === 'zh' ? '地区管理' : 'Region Management'}</span>
        </Space>
      }
      subTitle={
        lang === 'zh'
          ? '列出已开启与未开启的 AWS 地区，支持一键开启/关闭选装地区与收藏置顶'
          : 'View enabled and disabled AWS regions, opt-in/opt-out regions, and favorite to pin'
      }
      extra={
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={regionStatusLoading}
          onClick={onRefreshRegionStatuses}
        >
          {lang === 'zh' ? '刷新状态' : 'Refresh'}
        </Button>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {regionStatuses?.source === 'ec2_fallback' && (
          <Alert
            type="warning"
            showIcon
            message={
              lang === 'zh'
                ? '当前 IAM 权限不支持 account:ListRegions，已自动降级为 EC2 只读展示；开启/关闭地区需补充 account:EnableRegion / DisableRegion 权限。'
                : 'Fell back to EC2 DescribeRegions (read-only). Enable/Disable requires account:EnableRegion / DisableRegion permissions.'
            }
          />
        )}
        {regionStatuses?.source === 'catalog_fallback' && (
          <Alert
            type="info"
            showIcon
            message={
              lang === 'zh'
                ? '当前 IAM 权限不支持区域查询接口，已自动降级为内置商用地区列表（免 IAM 权限）。'
                : 'IAM lacks region listing permissions; showing built-in commercial region catalog.'
            }
          />
        )}

        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={8}>
            <Segmented
              value={regionStatusFilter}
              onChange={(v) => setRegionStatusFilter(v as 'all' | 'enabled' | 'disabled')}
              options={[
                {
                  value: 'all',
                  label:
                    lang === 'zh'
                      ? `全部 (${regionStatuses?.summary.total ?? 0})`
                      : `All (${regionStatuses?.summary.total ?? 0})`,
                },
                {
                  value: 'enabled',
                  label:
                    lang === 'zh'
                      ? `已开启 (${regionStatuses?.summary.enabled ?? 0})`
                      : `Enabled (${regionStatuses?.summary.enabled ?? 0})`,
                },
                {
                  value: 'disabled',
                  label:
                    lang === 'zh'
                      ? `未开启 (${regionStatuses?.summary.disabled ?? 0})`
                      : `Disabled (${regionStatuses?.summary.disabled ?? 0})`,
                },
              ]}
            />
            {(regionStatuses?.summary.transitioning ?? 0) > 0 && (
              <Tag color="processing">
                {lang === 'zh'
                  ? `处理中 ${regionStatuses?.summary.transitioning}`
                  : `Transitioning ${regionStatuses?.summary.transitioning}`}
              </Tag>
            )}
          </Space>
          <Input.Search
            allowClear
            size="small"
            value={regionStatusSearch}
            onChange={(e) => setRegionStatusSearch(e.target.value)}
            placeholder={lang === 'zh' ? '搜索地区名称或代码...' : 'Search region name or code...'}
            style={{ width: isMobile ? '100%' : 220 }}
          />
        </Space>

        <ProTable<RegionStatusItem>
          rowKey="code"
          size="small"
          scroll={{ x: 'max-content' }}
          search={false}
          options={false}
          loading={regionStatusLoading}
          dataSource={filteredRegionStatuses}
          pagination={{
            pageSize: 12,
            showSizeChanger: true,
            pageSizeOptions: [12, 20, 50],
            hideOnSinglePage: true,
          }}
          locale={{
            emptyText:
              lang === 'zh'
                ? '暂无匹配的地区，请点击右上角「刷新状态」获取 AWS 地区列表'
                : 'No matching regions. Click Refresh to load AWS regions.',
          }}
          columns={[
            {
              title: lang === 'zh' ? '收藏' : 'Fav',
              width: 58,
              align: 'center',
              render: (_, r) => {
                const fav = isFavorite(r.code);
                return (
                  <Tooltip
                    title={
                      fav
                        ? lang === 'zh'
                          ? '取消收藏'
                          : 'Unfavorite'
                        : lang === 'zh'
                          ? '收藏并置顶'
                          : 'Favorite & pin'
                    }
                  >
                    <Button
                      type="text"
                      size="small"
                      icon={
                        fav ? (
                          <StarFilled style={{ color: '#faad14' }} />
                        ) : (
                          <StarOutlined style={{ opacity: 0.45 }} />
                        )
                      }
                      onClick={() => toggleFavorite(r.code)}
                    />
                  </Tooltip>
                );
              },
            },
            {
              title: lang === 'zh' ? '地区' : 'Region',
              dataIndex: 'code',
              render: (_, r) => (
                <Space size={8}>
                  <span>{r.flag}</span>
                  <span>{lang === 'zh' ? r.name_zh : r.name_en}</span>
                  <Typography.Text code>{r.code}</Typography.Text>
                </Space>
              ),
            },
            {
              title: lang === 'zh' ? '状态' : 'Status',
              dataIndex: 'opt_status',
              width: 150,
              render: (_, r) => {
                if (r.opt_status === 'ENABLED_BY_DEFAULT') {
                  return (
                    <Badge
                      status="success"
                      text={lang === 'zh' ? '默认开启' : 'Enabled (Default)'}
                    />
                  );
                }
                if (r.opt_status === 'ENABLED') {
                  return (
                    <Badge
                      status="success"
                      text={lang === 'zh' ? '已开启 (选装)' : 'Enabled (Opt-in)'}
                    />
                  );
                }
                if (r.opt_status === 'ENABLING') {
                  return (
                    <Badge
                      status="processing"
                      text={lang === 'zh' ? '开启中...' : 'Enabling...'}
                    />
                  );
                }
                if (r.opt_status === 'DISABLING') {
                  return (
                    <Badge
                      status="warning"
                      text={lang === 'zh' ? '关闭中...' : 'Disabling...'}
                    />
                  );
                }
                return (
                  <Badge
                    status="default"
                    text={lang === 'zh' ? '未开启' : 'Disabled'}
                  />
                );
              },
            },
            {
              title: lang === 'zh' ? '操作' : 'Action',
              valueType: 'option',
              width: 220,
              render: (_, r) => {
                const busy = regionActionBusy === r.code;
                if (r.enabled) {
                  const actions: React.ReactNode[] = [
                    <Button
                      key="quota"
                      type="link"
                      size="small"
                      onClick={() => {
                        onCheckQuota(r.code);
                        quotaCardRef.current?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'nearest',
                        });
                      }}
                    >
                      {lang === 'zh' ? '查配额' : 'Quota'}
                    </Button>,
                    <Button
                      key="inst"
                      type="link"
                      size="small"
                      onClick={() => onJumpToInstances(r.code)}
                    >
                      {lang === 'zh' ? '查实例' : 'Instances'}
                    </Button>,
                  ];
                  if (r.can_disable) {
                    actions.push(
                      <Popconfirm
                        key="disable"
                        title={
                          lang === 'zh'
                            ? `确认关闭选装地区 ${r.code}？`
                            : `Disable opt-in region ${r.code}?`
                        }
                        description={
                          lang === 'zh'
                            ? '请确认该地区已无运行中资源，AWS 后台关闭通常需要数分钟。'
                            : 'Ensure no active resources remain. AWS takes a few minutes to disable.'
                        }
                        onConfirm={() => onToggleRegionOptIn(r.code, 'disable')}
                      >
                        <Button type="link" size="small" danger loading={busy}>
                          {lang === 'zh' ? '关闭' : 'Disable'}
                        </Button>
                      </Popconfirm>
                    );
                  }
                  return actions;
                }

                if (r.can_enable) {
                  return [
                    <Popconfirm
                      key="enable"
                      title={
                        lang === 'zh'
                          ? `确认开启选装地区 ${r.name_zh} (${r.code})？`
                          : `Enable opt-in region ${r.name_en} (${r.code})?`
                      }
                      description={
                        lang === 'zh'
                          ? '向 AWS 提交开启请求后通常需要 2–10 分钟生效，期间可点击右上角刷新进度。'
                          : 'Enabling a region usually takes 2–10 minutes on AWS.'
                      }
                      onConfirm={() => onToggleRegionOptIn(r.code, 'enable')}
                    >
                      <Button type="primary" ghost size="small" loading={busy}>
                        {lang === 'zh' ? '开启地区' : 'Enable Region'}
                      </Button>
                    </Popconfirm>,
                  ];
                }

                return [
                  <Typography.Text key="wait" type="secondary">
                    {lang === 'zh' ? 'AWS 处理中...' : 'Processing...'}
                  </Typography.Text>,
                ];
              },
            },
          ]}
        />
      </Space>
    </ProCard>
  </Space>
);
