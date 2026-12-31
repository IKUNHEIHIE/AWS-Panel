import { useEffect, useState } from 'react';
import { Button, Card, Col, Row, Space, Typography } from 'antd';
import { azure, type AzureVM, type Scope } from '../../azure';
import {
  diskMeter,
  estimate,
  ipPrice,
  money,
  publicIPv4,
  type Configuration,
  type Prices,
  type Sheet,
} from './cost';

type Category = keyof Prices;
const requests = new Map<string, { until: number; task: Promise<Sheet> }>();

function sheetKey(scope: Scope, region: string | undefined, kind: Category) {
  return [scope.account_id, scope.subscription, region, kind].join(':');
}

export function requestSheet(scope: Scope, region: string, kind: Category) {
  const key = sheetKey(scope, region, kind);
  const now = Date.now();
  for (const [id, entry] of requests) {
    if (entry.until <= now) requests.delete(id);
  }
  const entry = requests.get(key);
  if (entry) return entry.task;
  const task = azure.retail(scope, region, kind).catch(() => null);
  requests.set(key, { task, until: now + 300_000 });
  task.then((rates) => {
    if (!rates && requests.get(key)?.task === task) requests.delete(key);
  });
  return task;
}

// Requests use the existing panel session. No ARM inventory or token refresh is needed.
export function useSheet(
  scope: Scope,
  region: string | undefined,
  kind: Category,
  attempt = 0
): Sheet {
  const key = sheetKey(scope, region, kind);
  const [state, setState] = useState<{ key: string; attempt: number; rates: Sheet }>();
  useEffect(() => {
    if (!region) return;
    let active = true;
    requestSheet(scope, region, kind).then((rates) => {
      if (active) setState({ key, attempt, rates });
    });
    return () => {
      active = false;
    };
  }, [key, scope, region, kind, attempt]);
  return state?.key === key && state.attempt === attempt ? state.rates : undefined;
}
export function usePrices(scope: Scope, region?: string) {
  const [attempt, setAttempt] = useState(0);
  const compute = useSheet(scope, region, 'compute', attempt);
  const disk = useSheet(scope, region, 'disk', attempt);
  const ip = useSheet(scope, region, 'ip', attempt);
  return { compute, disk, ip, retry: () => setAttempt((n) => n + 1) };
}

export function IpCost({
  scope,
  region,
  meter = publicIPv4,
  zh,
}: {
  scope: Scope;
  region?: string;
  meter?: string | null;
  zh: boolean;
}) {
  const rates = useSheet(scope, meter && meter !== 'IPv6' ? region : undefined, 'ip');
  return (
    <Typography.Text type="secondary">
      {money(ipPrice(rates, meter ? [meter] : null), zh)}
    </Typography.Text>
  );
}

export function MonthlyEstimate({
  zh,
  prices,
  config,
}: {
  zh: boolean;
  prices: ReturnType<typeof usePrices>;
  config: Configuration;
}) {
  const result = estimate(prices, config);
  const tier = diskMeter(config.os_disk_type, config.os_disk_gb)?.split(' ')[0];
  const network = config.ip_meters;
  const names = [
    (zh ? '计算' : 'Compute') + (config.spot ? ' · Spot' : ''),
    (zh ? '系统盘' : 'OS disk') + (tier ? ' · ' + tier : ''),
    (zh ? '公网 IP' : 'Public IP') + (network?.length ? ' × ' + network.length : ''),
  ];
  const failed =
    prices.compute === null ||
    prices.disk === null ||
    (network?.some((m) => m !== 'IPv6') && prices.ip === null);
  return (
    <Card size="small" style={{ marginBlock: 12 }} styles={{ body: { padding: 14 } }}>
      <Space wrap style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
        <Typography.Text strong>
          {zh ? '预估月费（美元）' : 'Estimated monthly cost (USD)'}
        </Typography.Text>
        <Typography.Text
          strong
          type={result.total === null ? 'warning' : 'success'}
          style={{ fontSize: 18 }}
        >
          {result.total === null
            ? zh
              ? '报价不完整'
              : 'Incomplete estimate'
            : money(result.total, zh)}
        </Typography.Text>
      </Space>
      <Row gutter={[8, 8]}>
        {[result.compute, result.disk, result.ip].map((value, i) => (
          <Col key={i} span={8}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {names[i]}
            </Typography.Text>
            <div>
              <Typography.Text strong>{money(value, zh)}</Typography.Text>
            </div>
          </Col>
        ))}
      </Row>
      <div style={{ marginTop: 10 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {result.hourly != null && '$' + result.hourly + '/h · '}
          {zh
            ? '按每月 730 小时的零售价估算，未扣除免费额度和赠金，不含数据盘、流量、额外许可和磁盘操作费。'
            : 'Retail rates for 730 h, before credits and free allowances. Excludes data disks, traffic, extra licenses and disk operations.'}
          {config.spot &&
            (zh
              ? ' Spot 价格会波动，实例可能被回收。'
              : ' Spot rates vary and VMs may be evicted.')}
        </Typography.Text>
        {!!failed && (
          <Button type="link" size="small" onClick={prices.retry}>
            {zh ? '重试报价' : 'Retry prices'}
          </Button>
        )}
      </div>
    </Card>
  );
}

export function VMEstimate({ vm, scope, zh }: { vm: AzureVM; scope: Scope; zh: boolean }) {
  const prices = usePrices(scope, vm.region);
  return (
    <>
      <MonthlyEstimate prices={prices} config={vm} zh={zh} />
      {vm.spot == null && (
        <Typography.Text type="secondary">
          {zh
            ? '原缓存缺少计费配置，请点击「查询实例」更新。'
            : 'Refresh VMs to load billing details.'}
        </Typography.Text>
      )}
    </>
  );
}
