import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownOutlined,
  DownloadOutlined,
  EyeOutlined,
  GlobalOutlined,
  KeyOutlined,
  LockOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  RocketOutlined,
  SearchOutlined,
  SettingOutlined,
  UnlockOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  DrawerForm,
  ProCard,
  ProDescriptions,
  ProForm,
  ProFormDigit,
  ProFormSelect,
  ProFormText,
  ProFormTextArea,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Badge,
  Button,
  Checkbox,
  Col,
  Collapse,
  Drawer,
  Dropdown,
  Grid,
  Input,
  Modal,
  Popconfirm,
  Row,
  Segmented,
  Select,
  Space,
  Steps,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { MenuProps } from 'antd';
import dayjs from 'dayjs';
import { AccountSelect } from '../AccountSelect';
import { awsRegions } from '../api';
import { useAwsApi } from '../AwsScope';
import { useFavoriteSelectProps, useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type { AccountSummary, RegionInfo } from '../types';
import { LightsailBucketsTab } from './LightsailBucketsTab';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
  regions: RegionInfo[];
  defaultRegion: string;
}

function generateLightsailPassword(len = 16): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => chars[x % chars.length]).join('');
}

function generateLightsailName(regionCode: string): string {
  const short = regionCode.replace(/[^a-z0-9]/gi, '').slice(0, 6);
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `ls-${short}-${rand}`;
}

function isIpv6OnlyBundle(b: any): boolean {
  const id = String(b?.bundleId || '').toLowerCase();
  const name = String(b?.name || '').toLowerCase();
  return id.includes('ipv6') || name.includes('ipv6');
}

function bundleMatchesPlatform(b: any, platform: 'LINUX_UNIX' | 'WINDOWS'): boolean {
  const supported: string[] = Array.isArray(b?.supportedPlatforms) ? b.supportedPlatforms : [];
  if (supported.length > 0) return supported.includes(platform);
  const id = String(b?.bundleId || '').toLowerCase();
  return platform === 'WINDOWS' ? id.includes('win') : !id.includes('win');
}

export const LightsailPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
  regions,
  defaultRegion,
}) => {
  const api = useAwsApi();
  const { message, modal } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const allLsRegions = useMemo(() => regions.filter((r) => r.lightsail), [regions]);
  const allowedLsRegionCodes = activeAccount?.profile?.allowed_lightsail_regions || [];
  const lsRegions = useMemo(() => {
    if (allowedLsRegionCodes.length === 0) return allLsRegions;
    const set = new Set(allowedLsRegionCodes);
    const filtered = allLsRegions.filter((r) => set.has(r.code));
    return filtered.length > 0 ? filtered : allLsRegions;
  }, [allLsRegions, allowedLsRegionCodes]);
  const initialRegion = lsRegions.some((r) => r.code === defaultRegion)
    ? defaultRegion
    : lsRegions[0]?.code || 'ap-southeast-1';

  const cacheKey = `awspanel_ls_${accountKey}`;
  const cached = readSession<{
    activeTab?: 'instances' | 'static_ips' | 'buckets';
    region: string;
  }>(cacheKey, {
    activeTab: 'instances',
    region: initialRegion,
  });

  const [activeTab, setActiveTabState] = useState<'instances' | 'static_ips' | 'buckets'>(
    cached.activeTab || 'instances'
  );
  const setActiveTab = (t: 'instances' | 'static_ips' | 'buckets') => {
    setActiveTabState(t);
    writeSession(cacheKey, { activeTab: t });
  };
  const [region, setRegionState] = useState(cached.region);
  const list = awsRegions.forRegion(accountKey, region).lightsail;
  const snapshot = React.useSyncExternalStore(list.subscribe, list.get);
  const { loading } = snapshot;
  const current = snapshot.stale || snapshot.error ? undefined : snapshot.data;
  const instances = current?.instances ?? [];
  const staticIps = current?.static_ips ?? [];
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [actionBusy, setActionBusy] = useState(false);
  const [releasingIpName, setReleasingIpName] = useState<string | null>(null);
  const [detailInstance, setDetailInstance] = useState<any | null>(null);

  const setRegion = (r: string) => {
    if (r === region) return;
    setSelectedKeys([]);
    setDetailInstance(null);
    accessRequest.current++;
    setAccessOpen(false);
    setAccessInfo(null);
    setPortTarget(null);
    setPortStates([]);
    setRegionState(r);
    writeSession(cacheKey, { region: r });
  };
  const [catalog, setCatalog] = useState<{
    region?: string;
    blueprints: any[];
    bundles: any[];
    availability_zones: string[];
  } | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [portTarget, setPortTarget] = useState<string | null>(null);
  const [portLoading, setPortLoading] = useState(false);
  const [portStates, setPortStates] = useState<any[]>([]);
  const [lsFwForm] = ProForm.useForm();
  const [createForm] = ProForm.useForm();

  // EC2-style Launch Drawer state
  const [launchDrawerOpen, setLaunchDrawerOpen] = useState(false);
  const [launchRegion, setLaunchRegion] = useState(cached.region);
  const [launching, setLaunching] = useState(false);
  const [blueprintFilter, setBlueprintFilter] = useState<'LINUX_UNIX' | 'WINDOWS' | 'ALL'>('LINUX_UNIX');
  const [selectedBlueprintId, setSelectedBlueprintId] = useState<string>('');
  const [selectedBundleId, setSelectedBundleId] = useState<string>('');
  const [advSummary, setAdvSummary] = useState({
    instance_name: generateLightsailName(cached.region),
    availability_zone: `${cached.region}a`,
    ip_address_type: 'dualstack' as 'dualstack' | 'ipv4' | 'ipv6',
    count: 1,
    has_userdata: false,
  });

  // Launch Progress & Connect Info Modal state
  const [launchTracker, setLaunchTracker] = useState<{
    open: boolean;
    region: string;
    instanceNames: string[];
    isWindows: boolean;
    password: string;
    ipMode: string;
    polling: boolean;
    trackedInstances: any[];
    openingPortsFor?: string | null;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  // Access / SSH Key / Password modal state
  const [accessOpen, setAccessOpen] = useState(false);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessInfo, setAccessInfo] = useState<any>(null);

  const accessRequest = useRef(0);
  const openAccessModal = async (instance: any) => {
    const revision = ++accessRequest.current;
    const isWin = String(instance.blueprintId || '').toLowerCase().includes('windows');
    setAccessOpen(true);
    setAccessLoading(true);
    setAccessInfo(null);
    try {
      const res = await api.getLightsailAccess(region, instance.name, isWin ? 'rdp' : 'ssh');
      if (revision === accessRequest.current) setAccessInfo(res);
    } catch (e: any) {
      if (revision === accessRequest.current) message.error(e.message);
    } finally {
      if (revision === accessRequest.current) setAccessLoading(false);
    }
  };

  const downloadPem = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'application/x-pem-file' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const loadLightsailPorts = async (instanceName: string) => {
    setPortLoading(true);
    try {
      const res = await api.manageLightsailPorts({
        region,
        instance_name: instanceName,
        op: 'list',
      });
      setPortStates(res.port_states || []);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setPortLoading(false);
    }
  };

  useEffect(() => {
    if (allowedLsRegionCodes.length > 0 && lsRegions.length > 0 && !lsRegions.some((r) => r.code === region)) {
      const fallback = lsRegions[0].code;
      setRegion(fallback);
      setLaunchRegion(fallback);
      setCatalog(null);
    }
  }, [allowedLsRegionCodes, lsRegions, region]);

  const regionSelectProps = useRegionSelectProps(lsRegions, lang);

  const selectedBlueprintObj = useMemo(
    () => (catalog?.blueprints || []).find((b: any) => b.blueprintId === selectedBlueprintId) || null,
    [catalog, selectedBlueprintId]
  );

  const effectivePlatform: 'LINUX_UNIX' | 'WINDOWS' = useMemo(() => {
    if (selectedBlueprintObj?.platform === 'WINDOWS') return 'WINDOWS';
    if (String(selectedBlueprintId).toLowerCase().includes('windows')) return 'WINDOWS';
    if (!selectedBlueprintId && blueprintFilter === 'WINDOWS') return 'WINDOWS';
    return 'LINUX_UNIX';
  }, [selectedBlueprintObj, selectedBlueprintId, blueprintFilter]);

  const blueprintRawOptions = useMemo(() => {
    const all = catalog?.blueprints || [];
    const filtered =
      blueprintFilter === 'ALL' ? all : all.filter((b: any) => b.platform === blueprintFilter);
    // Prioritize clean OS-only blueprints ahead of app stacks
    const sorted = [...filtered].sort((a: any, b: any) => {
      const aOs = a.type === 'os' ? 0 : 1;
      const bOs = b.type === 'os' ? 0 : 1;
      if (aOs !== bOs) return aOs - bOs;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    return sorted.map((b: any) => ({
      label: `${b.name} (${b.blueprintId}) · ${b.type === 'os' ? (lang === 'zh' ? '纯系统' : 'OS') : lang === 'zh' ? '应用' : 'App'} · ${b.platform === 'WINDOWS' ? 'Windows' : 'Linux'}`,
      value: String(b.blueprintId),
    }));
  }, [catalog, blueprintFilter, lang]);

  const blueprintSelectProps = useFavoriteSelectProps(
    'lightsail_blueprints',
    blueprintRawOptions,
    lang,
    lang === 'zh' ? '其他镜像' : 'Other Blueprints'
  );

  const compatibleBundles = useMemo(() => {
    const all = catalog?.bundles || [];
    const wantIpv6Only = advSummary.ip_address_type === 'ipv6';
    const filtered = all.filter((b: any) => {
      if (!bundleMatchesPlatform(b, effectivePlatform)) return false;
      const v6Only = isIpv6OnlyBundle(b);
      return wantIpv6Only ? v6Only : !v6Only;
    });
    const list = filtered.length > 0 ? filtered : all.filter((b: any) => bundleMatchesPlatform(b, effectivePlatform));
    return [...list].sort((a: any, b: any) => Number(a.price || 0) - Number(b.price || 0));
  }, [catalog, effectivePlatform, advSummary.ip_address_type]);

  const selectedBundleObj = useMemo(
    () =>
      compatibleBundles.find((b: any) => b.bundleId === selectedBundleId) ||
      (catalog?.bundles || []).find((b: any) => b.bundleId === selectedBundleId) ||
      null,
    [compatibleBundles, catalog, selectedBundleId]
  );

  const bundleRawOptions = useMemo(
    () =>
      compatibleBundles.map((b: any) => {
        const transferTb =
          Number(b.transferPerMonthInGb || 0) >= 1024
            ? `${(Number(b.transferPerMonthInGb) / 1024).toFixed(Number(b.transferPerMonthInGb) % 1024 === 0 ? 0 : 1)}TB`
            : `${b.transferPerMonthInGb}GB`;
        const tag = isIpv6OnlyBundle(b) ? (lang === 'zh' ? '仅IPv6' : 'IPv6') : lang === 'zh' ? '双栈' : 'Dualstack';
        return {
          label: `$${b.price}/mo · ${b.cpuCount}C ${b.ramSizeInGb}G · ${b.diskSizeInGb}GB SSD · ${transferTb} ${lang === 'zh' ? '流量' : 'Transfer'} [${tag}] (${b.bundleId})`,
          value: String(b.bundleId),
        };
      }),
    [compatibleBundles, lang]
  );

  const bundleSelectProps = useFavoriteSelectProps(
    'lightsail_bundles',
    bundleRawOptions,
    lang,
    lang === 'zh' ? '按价格从低到高' : 'Bundles (Price: Low to High)'
  );

  const fetchInstances = async (targetRegion = region) => {
    const target = awsRegions.forRegion(accountKey, targetRegion).lightsail;
    setSelectedKeys([]);
    await target.refresh();
    const { data, error } = target.get();
    if (error) message.error(error);
    else if (data) message.success(
      lang === 'zh'
        ? `已加载 ${data.instances.length} 台 Lightsail 实例`
        : `Loaded ${data.instances.length} Lightsail instances`
    );
  };

  const catalogRequest = useRef(0);
  const launchLock = useRef(false);
  const ensureCatalog = async (targetRegion = launchRegion, autoFillDefaults = false) => {
    const revision = ++catalogRequest.current;
    setCatalogLoading(true);
    setCatalog(null);
    try {
      const res = await api.getLightsailCatalog(targetRegion);
      if (revision !== catalogRequest.current) return;
      const nextCat = { ...res, region: targetRegion };
      setCatalog(nextCat);

      const azs: string[] = res.availability_zones?.length
        ? res.availability_zones
        : [`${targetRegion}a`, `${targetRegion}b`, `${targetRegion}c`];
      const curAz = createForm.getFieldValue('availability_zone');
      const nextAz = curAz && azs.includes(curAz) ? curAz : azs[0];
      createForm.setFieldValue('availability_zone', nextAz);

      const blueprints: any[] = res.blueprints || [];
      const curBp = createForm.getFieldValue('blueprint_id');
      let nextBp = curBp;
      if (autoFillDefaults || !curBp || !blueprints.some((b) => b.blueprintId === curBp)) {
        const preferred =
          blueprints.find((b) => b.blueprintId === 'ubuntu_24_04') ||
          blueprints.find((b) => b.blueprintId === 'debian_12') ||
          blueprints.find((b) => b.platform === 'LINUX_UNIX' && b.type === 'os') ||
          blueprints[0];
        if (preferred) {
          nextBp = preferred.blueprintId;
          createForm.setFieldValue('blueprint_id', nextBp);
          setSelectedBlueprintId(nextBp);
        }
      }

      const bundles: any[] = res.bundles || [];
      const bpObj = blueprints.find((b) => b.blueprintId === nextBp);
      const plat: 'LINUX_UNIX' | 'WINDOWS' =
        bpObj?.platform === 'WINDOWS' || String(nextBp || '').toLowerCase().includes('windows')
          ? 'WINDOWS'
          : 'LINUX_UNIX';
      const curIpMode = createForm.getFieldValue('ip_address_type') || 'dualstack';
      const wantV6Only = curIpMode === 'ipv6';
      const matchedBundles = bundles
        .filter((b) => bundleMatchesPlatform(b, plat) && (wantV6Only ? isIpv6OnlyBundle(b) : !isIpv6OnlyBundle(b)))
        .sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
      const curBd = createForm.getFieldValue('bundle_id');
      if (autoFillDefaults || !curBd || !matchedBundles.some((b) => b.bundleId === curBd)) {
        if (matchedBundles[0]) {
          createForm.setFieldValue('bundle_id', matchedBundles[0].bundleId);
          setSelectedBundleId(matchedBundles[0].bundleId);
        }
      }

      setAdvSummary((prev) => ({ ...prev, availability_zone: nextAz }));
    } catch (e: any) {
      if (revision === catalogRequest.current) message.error(e.message);
    } finally {
      if (revision === catalogRequest.current) setCatalogLoading(false);
    }
  };

  // Auto-keep bundle compatible when user switches platform (Linux <-> Windows) or IP mode (dualstack <-> ipv6)
  useEffect(() => {
    if (!launchDrawerOpen || compatibleBundles.length === 0) return;
    if (!selectedBundleId || !compatibleBundles.some((b: any) => b.bundleId === selectedBundleId)) {
      const cheapest = compatibleBundles[0];
      setSelectedBundleId(cheapest.bundleId);
      createForm.setFieldValue('bundle_id', cheapest.bundleId);
    }
  }, [launchDrawerOpen, compatibleBundles, selectedBundleId, createForm]);

  // Poll launched Lightsail instances until running & IP assigned
  useEffect(() => {
    if (!launchTracker?.open || !launchTracker.polling) {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let querying = false;
    const doPoll = async () => {
      if (querying || cancelled) return;
      querying = true;
      try {
        const target = awsRegions.forRegion(accountKey, launchTracker.region).lightsail;
        const revision = target.revision();
        const res = await api.listLightsail(launchTracker.region);
        if (cancelled) return;
        const matched = (res.instances || []).filter((i: any) =>
          launchTracker.instanceNames.includes(i.name)
        );
        const allReady =
          matched.length >= launchTracker.instanceNames.length &&
          matched.every(
            (i: any) =>
              i.state?.name === 'running' &&
              Boolean(i.publicIpAddress || (i.ipv6Addresses && i.ipv6Addresses.length > 0))
          );
        setLaunchTracker((prev) =>
          prev
            ? {
                ...prev,
                trackedInstances: matched,
                polling: !allReady,
              }
            : null
        );
        if (allReady) {
          target.seed(res, revision);
          setRegion(launchTracker.region);
        }
      } catch {
        // retry on the next tick
      } finally {
        querying = false;
      }
    };

    doPoll();
    pollTimerRef.current = window.setInterval(doPoll, 4000);
    return () => {
      cancelled = true;
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [launchTracker?.open, launchTracker?.polling, launchTracker?.region, cacheKey]);

  const openLaunchDrawer = () => {
    const targetReg = region;
    const defaultName = generateLightsailName(targetReg);
    const defaultPwd = generateLightsailPassword(16);
    setLaunchRegion(targetReg);
    setBlueprintFilter('LINUX_UNIX');
    createForm.setFieldsValue({
      region: targetReg,
      instance_name: defaultName,
      availability_zone: `${targetReg}a`,
      ip_address_type: 'dualstack',
      count: 1,
      root_password: defaultPwd,
      user_data: '',
    });
    setAdvSummary({
      instance_name: defaultName,
      availability_zone: `${targetReg}a`,
      ip_address_type: 'dualstack',
      count: 1,
      has_userdata: false,
    });
    setLaunchDrawerOpen(true);
    if (!catalog || catalog.region !== targetReg) {
      ensureCatalog(targetReg, true);
    } else {
      // Reuse cached region catalog & apply clean defaults
      const azs = catalog.availability_zones?.length ? catalog.availability_zones : [`${targetReg}a`];
      const preferredBp =
        catalog.blueprints.find((b) => b.blueprintId === 'ubuntu_24_04') ||
        catalog.blueprints.find((b) => b.platform === 'LINUX_UNIX' && b.type === 'os') ||
        catalog.blueprints[0];
      const linuxBundles = catalog.bundles
        .filter((b) => bundleMatchesPlatform(b, 'LINUX_UNIX') && !isIpv6OnlyBundle(b))
        .sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
      createForm.setFieldsValue({
        availability_zone: azs[0],
        blueprint_id: preferredBp?.blueprintId,
        bundle_id: linuxBundles[0]?.bundleId,
      });
      if (preferredBp) setSelectedBlueprintId(preferredBp.blueprintId);
      if (linuxBundles[0]) setSelectedBundleId(linuxBundles[0].bundleId);
      setAdvSummary((prev) => ({ ...prev, availability_zone: azs[0] }));
    }
  };

  const selectedInstances = useMemo(
    () => instances.filter((i) => selectedKeys.includes(i.name)),
    [instances, selectedKeys]
  );
  const firstSelected = selectedInstances[0] || null;

  const doBatchAction = async (
    action: 'start' | 'stop' | 'reboot' | 'delete',
    releaseStaticIps = false
  ) => {
    if (selectedInstances.length === 0) return;
    setActionBusy(true);
    try {
      const names = selectedInstances.map((i) => String(i.name));
      const confirmed = releaseStaticIps ? staticIps
        .filter((ip) => names.includes(ip.attachedTo))
        .map(({ name, arn, attachedTo, ipAddress }) => ({ name, arn, attachedTo, ipAddress })) : undefined;
      const res = await api.lightsailAction(region, names, action, releaseStaticIps, confirmed);
      const okCount = res.succeeded?.length ?? names.length;
      const failCount = res.failed?.length ?? 0;
      const releasedNote =
        res.released_static_ips && res.released_static_ips.length > 0
          ? lang === 'zh'
            ? `，已同时释放 ${res.released_static_ips.length} 个静态 IP`
            : `, released ${res.released_static_ips.length} static IP(s)`
          : '';
      if (res.unconfirmed_static_ips?.length) {
        message.warning((lang === 'zh'
          ? '已提交删除，以下静态 IP 未确认释放，请刷新核查，闲置地址可能计费。'
          : 'Deletion submitted. Check these static IPs for possible idle charges. ') +
          res.unconfirmed_static_ips.join(', '), 10);
      }
      if (failCount > 0) {
        message.warning(
          lang === 'zh'
            ? `${action.toUpperCase()} 完成：${okCount} 台成功，${failCount} 台失败${releasedNote}`
            : `${action.toUpperCase()}: ${okCount} succeeded, ${failCount} failed${releasedNote}`
        );
      } else if (!res.unconfirmed_static_ips?.length) {
        message.success(`${action.toUpperCase()} (${okCount}) OK${releasedNote}`);
      }
      await fetchInstances();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setActionBusy(false);
    }
  };

  const findStaticIp = (instanceName: string) =>
    staticIps.find((s) => s.attachedTo === instanceName);

  const orphanedStaticIps = useMemo(
    () => staticIps.filter((s) => !s.isAttached && !s.attachedTo),
    [staticIps]
  );

  const handleReleaseStaticIp = async (sip: any) => {
    const { name: sipName, attachedTo = '' } = sip;
    setReleasingIpName(sipName);
    try {
      await api.lightsailStaticIp({
        region,
        instance_name: attachedTo,
        op: 'detach_release',
        static_ip_name: sipName,
        static_ip_arn: sip.arn,
        ip_address: sip.ipAddress,
      });
      message.success(
        lang === 'zh' ? `已释放静态 IP (${sipName})` : `Released Static IP (${sipName})`
      );
      await fetchInstances();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setReleasingIpName(null);
    }
  };

  const firstStaticIp = firstSelected ? findStaticIp(firstSelected.name) : null;

  const instanceStateMenuItems: MenuProps['items'] = [
    {
      key: 'start',
      icon: <PlayCircleOutlined />,
      label: lang === 'zh' ? '开机' : 'Start',
      onClick: () => doBatchAction('start'),
    },
    {
      key: 'stop',
      icon: <PoweroffOutlined />,
      label: lang === 'zh' ? '关机' : 'Stop',
      onClick: () => doBatchAction('stop'),
    },
    {
      key: 'reboot',
      icon: <ReloadOutlined />,
      label: lang === 'zh' ? '重启' : 'Reboot',
      onClick: () => doBatchAction('reboot'),
    },
    { type: 'divider' },
    {
      key: 'delete',
      icon: <DeleteOutlined />,
      label: lang === 'zh' ? '删除' : 'Delete',
      danger: true,
      onClick: () => {
        const attachedSips = selectedInstances
          .map((i) => findStaticIp(i.name))
          .filter(Boolean);
        let releaseSipsFlag = attachedSips.length > 0;
        modal.confirm({
          title:
            lang === 'zh'
              ? `危险操作：确认永久删除所选的 ${selectedInstances.length} 台 Lightsail 实例？`
              : `Permanently delete ${selectedInstances.length} selected Lightsail instance(s)?`,
          content:
            attachedSips.length > 0 ? (
              <div style={{ marginTop: 10 }}>
                <Checkbox
                  defaultChecked
                  onChange={(e) => {
                    releaseSipsFlag = e.target.checked;
                  }}
                >
                  {lang === 'zh'
                    ? `同时释放绑定的 ${attachedSips.length} 个静态 IP（${attachedSips
                        .map((s: any) => s.ipAddress || s.name)
                        .join(', ')}），避免闲置扣费`
                    : `Also release ${attachedSips.length} attached Static IP(s) to avoid idle charges`}
                </Checkbox>
              </div>
            ) : undefined,
          okText: lang === 'zh' ? '确认删除' : 'Delete',
          okButtonProps: { danger: true },
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: () => doBatchAction('delete', releaseSipsFlag),
        });
      },
    },
  ];

  const moreActionMenuItems: MenuProps['items'] = [
    {
      key: 'firewall',
      icon: <UnlockOutlined />,
      label: lang === 'zh' ? '防火墙' : 'Firewall',
      disabled: !firstSelected,
      onClick: () => {
        if (!firstSelected) return;
        setPortTarget(firstSelected.name);
        loadLightsailPorts(firstSelected.name);
      },
    },
    {
      key: 'static-ip',
      icon: <GlobalOutlined />,
      label: firstStaticIp
        ? lang === 'zh'
          ? '释放静态IP'
          : 'Release Static IP'
        : lang === 'zh'
          ? '绑定静态IP'
          : 'Attach Static IP',
      disabled: !firstSelected,
      onClick: () => {
        if (!firstSelected) return;
        const targetName = firstSelected.name;
        const sip = findStaticIp(targetName);
        modal.confirm({
          title: sip
            ? lang === 'zh'
              ? `确认解绑并释放 ${targetName} 的静态 IP (${sip.ipAddress || sip.name})？`
              : `Detach and release Static IP for ${targetName}?`
            : lang === 'zh'
              ? `为 ${targetName} 分配并绑定一个新的免费静态 IP？`
              : `Allocate and attach a new Static IP to ${targetName}?`,
          okText: lang === 'zh' ? '确认' : 'Confirm',
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: async () => {
            setActionBusy(true);
            try {
              if (sip) {
                await api.lightsailStaticIp({
                  region,
                  instance_name: targetName,
                  op: 'detach_release',
                  static_ip_name: sip.name,
                  static_ip_arn: sip.arn,
                  ip_address: sip.ipAddress,
                });
                message.success(lang === 'zh' ? '已解绑并释放静态 IP' : 'Static IP released');
              } else {
                await api.lightsailStaticIp({
                  region,
                  instance_name: targetName,
                  op: 'attach_new',
                });
                message.success(lang === 'zh' ? '已分配并绑定静态 IP' : 'Static IP attached');
              }
              await fetchInstances();
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setActionBusy(false);
            }
          },
        });
      },
    },
  ];

  const columns: ProColumns<any>[] = [
    {
      title: lang === 'zh' ? '实例名称' : 'Name',
      dataIndex: 'name',
      render: (_, r) => <Typography.Text strong>{r.name}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '状态' : 'State',
      dataIndex: ['state', 'name'],
      render: (_, r) => {
        const st = r.state?.name || 'unknown';
        const status = st === 'running' ? 'success' : st === 'stopped' ? 'error' : 'processing';
        return <Badge status={status} text={st} />;
      },
    },
    {
      title: lang === 'zh' ? '系统镜像' : 'Blueprint',
      dataIndex: 'blueprintName',
      render: (_, r) => <Tag>{r.blueprintName || r.blueprintId}</Tag>,
    },
    {
      title: lang === 'zh' ? '配置套餐' : 'Bundle',
      render: (_, r) => (
        <Space>
          <Tag color="blue">{r.bundleId}</Tag>
          <Typography.Text type="secondary">
            {r.hardware?.cpuCount}C / {r.hardware?.ramSizeInGb}G
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
      dataIndex: 'publicIpAddress',
      render: (_, r) => {
        const sip = findStaticIp(r.name);
        return (
          <Space>
            {r.publicIpAddress ? (
              <Typography.Text copyable code>
                {r.publicIpAddress}
              </Typography.Text>
            ) : (
              '-'
            )}
            {sip && <Tag color="gold">Static</Tag>}
          </Space>
        );
      },
    },
    {
      title: 'IPv6',
      render: (_, r) =>
        r.ipv6Addresses?.length ? (
          <Typography.Text copyable code>
            {r.ipv6Addresses[0]}
          </Typography.Text>
        ) : (
          '-'
        ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      width: 170,
      render: (_, r) => (
        <Space size={6}>
          <Button
            size="small"
            type="primary"
            ghost
            icon={<KeyOutlined />}
            onClick={() => openAccessModal(r)}
          >
            {lang === 'zh' ? '连接' : 'Connect'}
          </Button>
          <Button size="small" icon={<EyeOutlined />} onClick={() => setDetailInstance(r)}>
            {lang === 'zh' ? '详情' : 'Details'}
          </Button>
        </Space>
      ),
    },
  ];

  const staticIpColumns: ProColumns<any>[] = [
    {
      title: lang === 'zh' ? '静态 IP 名称' : 'Static IP Name',
      dataIndex: 'name',
      render: (_, r) => <Typography.Text strong>{r.name}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
      dataIndex: 'ipAddress',
      render: (_, r) =>
        r.ipAddress ? (
          <Typography.Text copyable code>
            {r.ipAddress}
          </Typography.Text>
        ) : (
          '-'
        ),
    },
    {
      title: lang === 'zh' ? '绑定状态' : 'Status',
      render: (_, r) =>
        r.isAttached || r.attachedTo ? (
          <Tag color="success">{lang === 'zh' ? '已绑定（免费）' : 'Attached (Free)'}</Tag>
        ) : (
          <Tag color="warning">
            {lang === 'zh' ? '未绑定（闲置收费 $0.005/h）' : 'Unattached ($0.005/hr)'}
          </Tag>
        ),
    },
    {
      title: lang === 'zh' ? '绑定实例' : 'Attached Instance',
      dataIndex: 'attachedTo',
      render: (_, r) =>
        r.attachedTo ? <Tag color="blue">{r.attachedTo}</Tag> : <Typography.Text type="secondary">-</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '创建时间' : 'Created At',
      dataIndex: 'createdAt',
      render: (_, r) => {
        if (!r.createdAt) return '-';
        const d =
          typeof r.createdAt === 'number'
            ? dayjs(r.createdAt > 1e12 ? r.createdAt : r.createdAt * 1000)
            : dayjs(r.createdAt);
        return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : String(r.createdAt);
      },
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      width: 150,
      render: (_, r) => {
        const attached = Boolean(r.isAttached || r.attachedTo);
        return (
          <Popconfirm
            title={
              attached
                ? lang === 'zh'
                  ? `确认解绑并永久释放静态 IP ${r.ipAddress || r.name}？（实例 ${r.attachedTo} 将恢复动态 IP）`
                  : `Detach and release ${r.ipAddress || r.name}?`
                : lang === 'zh'
                  ? `确认永久释放闲置静态 IP ${r.ipAddress || r.name}？`
                  : `Permanently release unattached Static IP ${r.ipAddress || r.name}?`
            }
            onConfirm={() => handleReleaseStaticIp(r)}
          >
            <Button
              size="small"
              danger
              type={attached ? 'default' : 'primary'}
              icon={<DeleteOutlined />}
              loading={releasingIpName === r.name}
            >
              {attached
                ? lang === 'zh'
                  ? '解绑并释放'
                  : 'Detach & Release'
                : lang === 'zh'
                  ? '释放'
                  : 'Release'}
            </Button>
          </Popconfirm>
        );
      },
    },
  ];

  return (
    <>
      {snapshot.error && activeTab !== 'buckets' && (
        <Alert type="error" showIcon message={snapshot.error} style={{ marginBottom: 12 }} />
      )}
      <ProCard bordered size="small" style={{ marginBottom: 12 }}>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', alignItems: 'center' }}>
          <Space wrap size={10}>
            <Space size={6}>
              <UserOutlined style={{ color: '#52c41a' }} />
              <Typography.Text strong>
                {lang === 'zh' ? '当前账户' : 'Account'}
              </Typography.Text>
            </Space>
            <AccountSelect
              accounts={accounts}
              value={activeAccount?.id}
              onChange={(id) => {
                onSelectAccount(id);
                setCatalog(null);
              }}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 220 : 280 }}
            />
          </Space>
          {activeAccount && (
            <Space wrap size={8}>
              {activeAccount.profile?.account_type === 'free_plan' && allowedLsRegionCodes.length > 0 && (
                <Tag color="purple" style={{ margin: 0 }}>
                  {lang === 'zh'
                    ? `AWS Free Plan · 仅显示可用地区 (${lsRegions.length})`
                    : `AWS Free Plan · ${lsRegions.length} allowed region(s)`}
                </Tag>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {activeAccount.account_id
                  ? `Account ${activeAccount.account_id}`
                  : activeAccount.access_key_preview}
                {activeAccount.note ? ` · ${activeAccount.note}` : ''}
              </Typography.Text>
            </Space>
          )}
        </Space>
      </ProCard>

      <ProCard
        bordered
        tabs={{
          activeKey: activeTab,
          onChange: (k) => setActiveTab(k as 'instances' | 'static_ips' | 'buckets'),
          tabBarExtraContent:
            activeTab === 'instances' ? (
              <Space size={8} wrap>
                <Dropdown
                  disabled={selectedInstances.length === 0 || actionBusy}
                  trigger={['click']}
                  menu={{ items: instanceStateMenuItems }}
                >
                  <Button
                    size={isMobile ? 'small' : 'middle'}
                    disabled={selectedInstances.length === 0}
                    loading={actionBusy}
                  >
                    <Space size={4}>
                      <span>{lang === 'zh' ? '实例状态' : 'Instance State'}</span>
                      <DownOutlined style={{ fontSize: 11 }} />
                    </Space>
                  </Button>
                </Dropdown>
                <Dropdown
                  disabled={selectedInstances.length === 0 || actionBusy}
                  trigger={['click']}
                  menu={{ items: moreActionMenuItems }}
                >
                  <Button
                    size={isMobile ? 'small' : 'middle'}
                    disabled={selectedInstances.length === 0}
                    loading={actionBusy}
                  >
                    <Space size={4}>
                      <span>{lang === 'zh' ? '更多' : 'More'}</span>
                      <DownOutlined style={{ fontSize: 11 }} />
                    </Space>
                  </Button>
                </Dropdown>
                <Button
                  type="primary"
                  size={isMobile ? 'small' : 'middle'}
                  icon={<RocketOutlined />}
                  onClick={openLaunchDrawer}
                >
                  {lang === 'zh' ? '启动实例' : 'Launch Instance'}
                </Button>
              </Space>
            ) : null,
          items: [
            {
              key: 'instances',
              label: (
                <Space size={6}>
                  <DesktopOutlined />
                  <span>{lang === 'zh' ? '实例管理' : 'Instances'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap style={{ width: '100%' }}>
                    <Select
                      {...regionSelectProps}
                      value={region}
                      onChange={(v) => {
                        setRegion(v);
                        setCatalog(null);
                      }}
                      style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
                    />
                    <Button
                      type="primary"
                      icon={<SearchOutlined />}
                      loading={loading}
                      onClick={() => fetchInstances()}
                    >
                      {lang === 'zh' ? '检查实例' : 'Check Instances'}
                    </Button>
                  </Space>

                  {orphanedStaticIps.length > 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      message={
                        lang === 'zh'
                          ? `当前区域检测到 ${orphanedStaticIps.length} 个未绑定的闲置静态 IP（闲置按 $0.005/小时 扣费）`
                          : `${orphanedStaticIps.length} unattached Static IP(s) detected in ${region} ($0.005/hr while idle)`
                      }
                      action={
                        <Button size="small" type="primary" ghost onClick={() => setActiveTab('static_ips')}>
                          {lang === 'zh' ? '前往 IP 管理处理' : 'Manage Static IPs'}
                        </Button>
                      }
                    />
                  )}

                  <ProTable
                    rowKey="name"
                    columns={columns}
                    dataSource={instances}
                    loading={loading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={false}
                    rowSelection={{
                      selectedRowKeys: selectedKeys,
                      onChange: setSelectedKeys,
                    }}
                    tableAlertRender={false}
                    locale={{
                      emptyText:
                        lang === 'zh'
                          ? '请选择区域并点击「检查实例」，或点击右上角「启动实例」'
                          : 'Select a region and click Check, or Launch a new instance',
                    }}
                  />
                </Space>
              ),
            },
            {
              key: 'static_ips',
              label: (
                <Space size={6}>
                  <GlobalOutlined />
                  <span>{lang === 'zh' ? 'IP 管理' : 'Static IPs'}</span>
                  {orphanedStaticIps.length > 0 && (
                    <Tag color="warning" style={{ margin: 0, fontSize: 11, lineHeight: '16px' }}>
                      {orphanedStaticIps.length} {lang === 'zh' ? '闲置' : 'Idle'}
                    </Tag>
                  )}
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                    <Space wrap>
                      <Select
                        {...regionSelectProps}
                        value={region}
                        onChange={(v) => {
                          setRegion(v);
                          setCatalog(null);
                        }}
                        style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
                      />
                      <Button
                        type="primary"
                        icon={<ReloadOutlined />}
                        loading={loading}
                        onClick={() => fetchInstances()}
                      >
                        {lang === 'zh' ? '刷新静态 IP' : 'Refresh Static IPs'}
                      </Button>
                    </Space>
                    {orphanedStaticIps.length > 0 && (
                      <Popconfirm
                        title={
                          lang === 'zh'
                            ? `确认一次性释放全部 ${orphanedStaticIps.length} 个未绑定的闲置静态 IP？`
                            : `Release all ${orphanedStaticIps.length} unattached Static IPs?`
                        }
                        onConfirm={async () => {
                          setActionBusy(true);
                          try {
                            for (const sip of orphanedStaticIps) {
                              await api.lightsailStaticIp({
                                region,
                                instance_name: '',
                                op: 'detach_release',
                                static_ip_name: sip.name,
                                static_ip_arn: sip.arn,
                                ip_address: sip.ipAddress,
                              });
                            }
                            message.success(
                              lang === 'zh'
                                ? `已释放 ${orphanedStaticIps.length} 个闲置静态 IP`
                                : `Released ${orphanedStaticIps.length} idle Static IP(s)`
                            );
                            await fetchInstances();
                          } catch (e: any) {
                            message.error(e.message);
                          } finally {
                            setActionBusy(false);
                          }
                        }}
                      >
                        <Button danger type="primary" icon={<DeleteOutlined />} loading={actionBusy}>
                          {lang === 'zh'
                            ? `释放全部闲置静态 IP (${orphanedStaticIps.length})`
                            : `Release All Idle (${orphanedStaticIps.length})`}
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>

                  <ProTable
                    rowKey="name"
                    columns={staticIpColumns}
                    dataSource={staticIps}
                    loading={loading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={false}
                    locale={{
                      emptyText:
                        lang === 'zh'
                          ? '当前区域暂无 Lightsail 静态 IP（点击「刷新静态 IP」拉取最新状态）'
                          : 'No Lightsail Static IPs in this region',
                    }}
                  />
                </Space>
              ),
            },
            {
              key: 'buckets',
              label: (
                <Space size={6}>
                  <DatabaseOutlined />
                  <span>{lang === 'zh' ? '对象存储 (S3)' : 'Object Storage (S3)'}</span>
                </Space>
              ),
              children: (
                <LightsailBucketsTab
                  key={region}
                  lang={lang}
                  accountKey={accountKey}
                  region={region}
                  onChangeRegion={(v) => {
                    setRegion(v);
                    setCatalog(null);
                  }}
                  regionSelectProps={regionSelectProps}
                  isMobile={isMobile}
                />
              ),
            },
          ],
        }}
      />

      {/* Drawer: Lightsail Instance Details */}
      <Drawer
        open={Boolean(detailInstance)}
        onClose={() => setDetailInstance(null)}
        width={isMobile ? '100%' : 580}
        title={detailInstance ? `${detailInstance.name}` : ''}
      >
        {detailInstance && (
          <ProDescriptions
            column={1}
            bordered
            dataSource={detailInstance}
            columns={[
              { title: lang === 'zh' ? '实例名称' : 'Name', dataIndex: 'name', copyable: true },
              {
                title: lang === 'zh' ? '状态' : 'State',
                render: (_, r) => r.state?.name || '-',
              },
              {
                title: lang === 'zh' ? '区域 / 可用区' : 'Region / AZ',
                render: (_, r) => r.location?.availabilityZone || region,
              },
              {
                title: lang === 'zh' ? '系统镜像' : 'Blueprint',
                render: (_, r) => `${r.blueprintName || '-'} (${r.blueprintId || '-'})`,
              },
              { title: lang === 'zh' ? '套餐规格' : 'Bundle', dataIndex: 'bundleId' },
              {
                title: lang === 'zh' ? 'CPU / 内存' : 'CPU / RAM',
                render: (_, r) => `${r.hardware?.cpuCount ?? '-'} vCPU / ${r.hardware?.ramSizeInGb ?? '-'} GB`,
              },
              {
                title: lang === 'zh' ? '磁盘大小' : 'Disk Size',
                render: (_, r) => {
                  const disks: any[] = r.hardware?.disks || [];
                  if (disks.length === 0) return '-';
                  const total = disks.reduce((sum, d) => sum + Number(d.sizeInGb || 0), 0);
                  return (
                    <Space direction="vertical" size={4}>
                      <Typography.Text strong>
                        {lang === 'zh' ? `总计 ${total} GB` : `Total ${total} GB`}
                      </Typography.Text>
                      <Space wrap size={6}>
                        {disks.map((d: any) => (
                          <Tag key={d.name || d.path} color="blue" style={{ margin: 0 }}>
                            {d.isSystemDisk ? (lang === 'zh' ? '系统盘' : 'System') : d.name} · {d.sizeInGb} GB SSD
                          </Tag>
                        ))}
                      </Space>
                    </Space>
                  );
                },
              },
              {
                title: lang === 'zh' ? '月流量额度' : 'Monthly Transfer',
                render: (_, r) => {
                  const gb = Number(r.networking?.monthlyTransfer?.gbPerMonthAllocated || 0);
                  if (!gb) return '-';
                  return gb >= 1024 ? `${(gb / 1024).toFixed(gb % 1024 === 0 ? 0 : 1)} TB` : `${gb} GB`;
                },
              },
              {
                title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
                render: (_, r) => {
                  const sip = findStaticIp(r.name);
                  return r.publicIpAddress ? (
                    <Space size={6}>
                      <Typography.Text copyable code>{r.publicIpAddress}</Typography.Text>
                      {sip && <Tag color="gold">Static</Tag>}
                    </Space>
                  ) : (
                    '-'
                  );
                },
              },
              {
                title: 'IPv6',
                render: (_, r) =>
                  r.ipv6Addresses?.length ? (
                    <Typography.Text copyable code>{r.ipv6Addresses[0]}</Typography.Text>
                  ) : (
                    '-'
                  ),
              },
              {
                title: lang === 'zh' ? '内网 IPv4' : 'Private IPv4',
                dataIndex: 'privateIpAddress',
                copyable: true,
              },
              { title: lang === 'zh' ? '默认用户名' : 'Username', dataIndex: 'username' },
              { title: lang === 'zh' ? '网络模式' : 'IP Mode', dataIndex: 'ipAddressType' },
              { title: lang === 'zh' ? '创建时间' : 'Created At', dataIndex: 'createdAt' },
            ]}
          />
        )}
      </Drawer>

      {/* DrawerForm: EC2-Style Streamlined Lightsail Launch */}
      <DrawerForm
        open={launchDrawerOpen}
        onOpenChange={setLaunchDrawerOpen}
        form={createForm}
        width={isMobile ? '100%' : 760}
        title={
          <Space size={8} wrap>
            <span>{lang === 'zh' ? '启动 Lightsail 实例' : 'Launch Lightsail Instance'}</span>
            {activeAccount && (
              <Tag icon={<UserOutlined />} color="blue" style={{ margin: 0 }}>
                {activeAccount.name}
              </Tag>
            )}
          </Space>
        }
        drawerProps={{ destroyOnClose: false }}
        submitter={{
          searchConfig: {
            submitText: lang === 'zh' ? '立即启动实例' : 'Launch Now',
            resetText: lang === 'zh' ? '取消' : 'Cancel',
          },
          submitButtonProps: {
            type: 'primary',
            icon: <RocketOutlined />,
            loading: launching,
          },
        }}
        onValuesChange={(changed) => {
          if (changed.blueprint_id) {
            setSelectedBlueprintId(changed.blueprint_id);
          }
          if (changed.bundle_id) {
            setSelectedBundleId(changed.bundle_id);
          }
          setAdvSummary({
            instance_name: String(createForm.getFieldValue('instance_name') || ''),
            availability_zone: String(createForm.getFieldValue('availability_zone') || `${launchRegion}a`),
            ip_address_type: (createForm.getFieldValue('ip_address_type') || 'dualstack') as
              | 'dualstack'
              | 'ipv4'
              | 'ipv6',
            count: Number(createForm.getFieldValue('count') || 1),
            has_userdata: Boolean(createForm.getFieldValue('user_data')),
          });
        }}
        onFinish={async (vals: any) => {
          const targetReg = vals.region || launchRegion;
          if (launchLock.current) return false;
          if (catalogLoading || catalog?.region !== targetReg) {
            message.warning(lang === 'zh' ? '请先加载当前区域的镜像与套餐' : 'Load the selected region’s catalog first');
            return false;
          }
          launchLock.current = true;
          setLaunching(true);
          try {
            const instanceName = (vals.instance_name || '').trim() || generateLightsailName(targetReg);
            const az = vals.availability_zone || catalog?.availability_zones?.[0] || `${targetReg}a`;
            const res = await api.launchLightsail({
              region: targetReg,
              instance_name: instanceName,
              availability_zone: az,
              blueprint_id: vals.blueprint_id,
              bundle_id: vals.bundle_id,
              root_password: vals.root_password || '',
              count: Number(vals.count || 1),
              ip_address_type: vals.ip_address_type || 'dualstack',
              user_data: vals.user_data || '',
            });
            if (res.unsaved_passwords?.length) {
              message.warning((lang === 'zh'
                ? '创建请求已提交，以下实例的密码未能托管，请立即自行保存，勿重复开机。'
                : 'Launch submitted. Save the password now. Vault write failed for ') +
                res.unsaved_passwords.join(', '), 0);
            } else message.success(
              lang === 'zh'
                ? 'Lightsail 实例创建请求已提交，正在自动轮询获取公网 IP...'
                : 'Lightsail instance launch submitted'
            );
            setLaunchDrawerOpen(false);
            setLaunchTracker({
              open: true,
              region: targetReg,
              instanceNames: res.instance_names || [instanceName],
              isWindows: Boolean(res.is_windows),
              password: vals.root_password || '',
              ipMode: vals.ip_address_type || 'dualstack',
              polling: true,
              trackedInstances: [],
            });
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          } finally {
            launchLock.current = false;
            setLaunching(false);
          }
        }}
      >
        {/* Core 4 Fields */}
        <Row gutter={16}>
          <Col xs={24} sm={12}>
            <ProFormSelect
              name="region"
              label={lang === 'zh' ? '1. 区域' : '1. Region'}
              options={regionSelectProps.options as any}
              showSearch
              rules={[{ required: true }]}
              fieldProps={{
                filterOption: regionSelectProps.filterOption,
                optionRender: regionSelectProps.optionRender,
                onChange: (val: string) => {
                  setLaunchRegion(val);
                  const newName = generateLightsailName(val);
                  createForm.setFieldsValue({
                    instance_name: newName,
                    availability_zone: `${val}a`,
                  });
                  setAdvSummary((p) => ({
                    ...p,
                    instance_name: newName,
                    availability_zone: `${val}a`,
                  }));
                  ensureCatalog(val, false);
                },
              }}
            />
          </Col>
          <Col xs={24} sm={12}>
            <ProFormSelect
              name="blueprint_id"
              label={
                <Space size={8}>
                  <span>{lang === 'zh' ? '2. 镜像 (Blueprint)' : '2. Blueprint'}</span>
                  <Segmented
                    size="small"
                    value={blueprintFilter}
                    onChange={(v) => setBlueprintFilter(v as 'LINUX_UNIX' | 'WINDOWS' | 'ALL')}
                    options={[
                      { label: 'Linux', value: 'LINUX_UNIX' },
                      { label: 'Windows', value: 'WINDOWS' },
                      { label: lang === 'zh' ? '全部' : 'All', value: 'ALL' },
                    ]}
                  />
                </Space>
              }
              showSearch
              rules={[{ required: true }]}
              fieldProps={{
                loading: catalogLoading,
                options: blueprintSelectProps.options,
                filterOption: blueprintSelectProps.filterOption,
                optionRender: blueprintSelectProps.optionRender,
              }}
            />
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24}>
            <ProFormSelect
              name="bundle_id"
              label={
                <Space size={8} wrap>
                  <span>
                    {lang === 'zh'
                      ? '3. 套餐规格（已按平台防呆并按价格升序）'
                      : '3. Plan / Bundle (Price: Low to High)'}
                  </span>
                  <Tag color={effectivePlatform === 'WINDOWS' ? 'purple' : 'blue'} style={{ margin: 0 }}>
                    {effectivePlatform === 'WINDOWS' ? 'Windows' : 'Linux'}
                  </Tag>
                  {selectedBundleObj && (
                    <Tag color="green" style={{ margin: 0 }}>
                      ${selectedBundleObj.price}/mo · {selectedBundleObj.cpuCount}C{' '}
                      {selectedBundleObj.ramSizeInGb}G · {selectedBundleObj.diskSizeInGb}GB ·{' '}
                      {Number(selectedBundleObj.transferPerMonthInGb || 0) >= 1024
                        ? `${(Number(selectedBundleObj.transferPerMonthInGb) / 1024).toFixed(
                            Number(selectedBundleObj.transferPerMonthInGb) % 1024 === 0 ? 0 : 1
                          )}TB`
                        : `${selectedBundleObj.transferPerMonthInGb}GB`}
                    </Tag>
                  )}
                </Space>
              }
              showSearch
              rules={[{ required: true }]}
              fieldProps={{
                loading: catalogLoading,
                options: bundleSelectProps.options,
                filterOption: bundleSelectProps.filterOption,
                optionRender: bundleSelectProps.optionRender,
              }}
            />
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24}>
            <ProFormText
              name="root_password"
              label={
                lang === 'zh'
                  ? '4. 登录密码（root / Administrator，留空则仅用区域默认私钥）'
                  : '4. Login Password (Optional, leave blank for default SSH key)'
              }
              fieldProps={{
                addonAfter: (
                  <Tooltip title={lang === 'zh' ? '重新生成随机密码' : 'Generate random password'}>
                    <Button
                      type="text"
                      size="small"
                      icon={<ReloadOutlined />}
                      onClick={() => createForm.setFieldValue('root_password', generateLightsailPassword(16))}
                    />
                  </Tooltip>
                ),
              }}
            />
          </Col>
        </Row>

        {/* Collapsible Advanced Options with Live Summary Tags */}
        <Collapse
          size="small"
          style={{ marginTop: 4 }}
          items={[
            {
              key: 'advanced',
              label: (
                <Space wrap size={6}>
                  <SettingOutlined />
                  <span>{lang === 'zh' ? '高级选项' : 'Advanced Options'}</span>
                  <Tag>{advSummary.instance_name || 'auto'}</Tag>
                  <Tag color="blue">{advSummary.availability_zone}</Tag>
                  <Tag color={advSummary.ip_address_type === 'ipv6' ? 'purple' : 'cyan'}>
                    {advSummary.ip_address_type === 'dualstack'
                      ? lang === 'zh'
                        ? '双栈 IPv4+IPv6'
                        : 'Dualstack'
                      : advSummary.ip_address_type === 'ipv6'
                        ? lang === 'zh'
                          ? '仅 IPv6'
                          : 'IPv6 Only'
                        : lang === 'zh'
                          ? '仅 IPv4'
                          : 'IPv4 Only'}
                  </Tag>
                  <Tag>
                    {advSummary.count} {lang === 'zh' ? '台' : 'x'}
                  </Tag>
                  {advSummary.has_userdata && <Tag color="green">UserData</Tag>}
                </Space>
              ),
              children: (
                <div style={{ paddingTop: 8 }}>
                  <Row gutter={16}>
                    <Col xs={24} sm={9}>
                      <ProFormText
                        name="instance_name"
                        label={lang === 'zh' ? '实例名称' : 'Instance Name'}
                        placeholder="ls-sg-01"
                        rules={[{ required: true }]}
                        fieldProps={{
                          addonAfter: (
                            <Tooltip title={lang === 'zh' ? '随机生成名称' : 'Random name'}>
                              <Button
                                type="text"
                                size="small"
                                icon={<ReloadOutlined />}
                                onClick={() => {
                                  const n = generateLightsailName(launchRegion);
                                  createForm.setFieldValue('instance_name', n);
                                  setAdvSummary((p) => ({ ...p, instance_name: n }));
                                }}
                              />
                            </Tooltip>
                          ),
                        }}
                      />
                    </Col>
                    <Col xs={12} sm={6}>
                      <ProFormSelect
                        name="availability_zone"
                        label={lang === 'zh' ? '可用区 (AZ)' : 'Availability Zone'}
                        rules={[{ required: true }]}
                        fieldProps={{ loading: catalogLoading }}
                        options={(
                          catalog?.availability_zones || [
                            `${launchRegion}a`,
                            `${launchRegion}b`,
                            `${launchRegion}c`,
                          ]
                        ).map((az) => ({ label: az, value: az }))}
                      />
                    </Col>
                    <Col xs={12} sm={6}>
                      <ProFormSelect
                        name="ip_address_type"
                        label={lang === 'zh' ? '网络模式' : 'IP Mode'}
                        allowClear={false}
                        options={[
                          { label: lang === 'zh' ? '双栈 IPv4+IPv6（默认）' : 'Dualstack', value: 'dualstack' },
                          { label: lang === 'zh' ? '仅 IPv4' : 'IPv4 Only', value: 'ipv4' },
                          { label: lang === 'zh' ? '仅 IPv6（超低价套餐）' : 'IPv6 Only (Cheapest)', value: 'ipv6' },
                        ]}
                      />
                    </Col>
                    <Col xs={12} sm={3}>
                      <ProFormDigit
                        name="count"
                        label={lang === 'zh' ? '数量' : 'Count'}
                        min={1}
                        max={10}
                        fieldProps={{ style: { width: '100%' } }}
                      />
                    </Col>
                  </Row>
                  <ProFormTextArea
                    name="user_data"
                    label={lang === 'zh' ? '附加开机脚本 (UserData，可选)' : 'Extra Launch Script (Optional)'}
                    placeholder="#!/bin/bash"
                    fieldProps={{ rows: 3 }}
                  />
                </div>
              ),
            },
          ]}
        />
      </DrawerForm>

      {/* Modal: Lightsail Launch Progress & Connect Info Tracker */}
      <Modal
        open={Boolean(launchTracker?.open)}
        onCancel={() =>
          setLaunchTracker((prev) => (prev ? { ...prev, open: false, polling: false } : null))
        }
        width={isMobile ? 'calc(100vw - 16px)' : 760}
        title={
          launchTracker?.polling
            ? lang === 'zh'
              ? `正在启动 Lightsail 实例 (${launchTracker.region})...`
              : `Launching Lightsail Instance (${launchTracker.region})...`
            : lang === 'zh'
              ? `Lightsail 实例已就绪 (${launchTracker?.region || ''})`
              : `Lightsail Instance Ready (${launchTracker?.region || ''})`
        }
        footer={[
          <Button
            key="refresh"
            icon={<ReloadOutlined />}
            onClick={async () => {
              if (!launchTracker) return;
              const res = await api.listLightsail(launchTracker.region);
              const matched = (res.instances || []).filter((i: any) =>
                launchTracker.instanceNames.includes(i.name)
              );
              setLaunchTracker((prev) => (prev ? { ...prev, trackedInstances: matched } : null));
            }}
          >
            {lang === 'zh' ? '手动刷新' : 'Refresh'}
          </Button>,
          <Button
            key="close"
            type="primary"
            onClick={() => {
              const targetReg = launchTracker?.region || region;
              setLaunchTracker((prev) => (prev ? { ...prev, open: false, polling: false } : null));
              setRegion(targetReg);
              fetchInstances(targetReg);
            }}
          >
            {lang === 'zh' ? '完成并查看列表' : 'Done & View List'}
          </Button>,
        ]}
      >
        {launchTracker && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Steps
              size="small"
              current={
                launchTracker.trackedInstances.length > 0 &&
                launchTracker.trackedInstances.every(
                  (i: any) =>
                    i.state?.name === 'running' &&
                    Boolean(i.publicIpAddress || (i.ipv6Addresses && i.ipv6Addresses.length > 0))
                )
                  ? 2
                  : 1
              }
              items={[
                { title: lang === 'zh' ? '已提交创建' : 'Submitted' },
                {
                  title: lang === 'zh' ? '分配公网 IP & 启动中' : 'Provisioning & Booting',
                  status: launchTracker.polling ? 'process' : 'finish',
                },
                { title: lang === 'zh' ? '运行中 · 可连接' : 'Running & Ready' },
              ]}
            />

            {launchTracker.password && (
              <Alert
                type="info"
                showIcon
                message={
                  lang === 'zh'
                    ? '已注入开机密码脚本：实例进入 running 后约 30–60 秒即可使用密码登录；也可随时点击「连接/密钥」下载区域默认 .pem 私钥。'
                    : 'Password bootstrap script injected; wait ~30–60s after running before logging in with password.'
                }
              />
            )}

            {launchTracker.instanceNames.map((name) => {
              const inst = launchTracker.trackedInstances.find((i: any) => i.name === name);
              const ip = inst?.publicIpAddress || inst?.ipv6Addresses?.[0] || '';
              const st = inst?.state?.name || 'pending';
              const sshUser = launchTracker.password ? 'root' : inst?.username || 'ubuntu';
              return (
                <ProCard
                  key={name}
                  bordered
                  size="small"
                  title={
                    <Space>
                      <Typography.Text strong>{name}</Typography.Text>
                      <Badge
                        status={st === 'running' ? 'success' : 'processing'}
                        text={st}
                      />
                    </Space>
                  }
                  extra={
                    st === 'running' && (
                      <Space size={8}>
                        <Button
                          size="small"
                          icon={<KeyOutlined />}
                          onClick={() => inst && openAccessModal(inst)}
                        >
                          {lang === 'zh' ? '默认密钥' : 'Default Key'}
                        </Button>
                        <Popconfirm
                          title={
                            lang === 'zh'
                              ? `一键放行 ${name} 的全部端口 (0-65535 ALL)？`
                              : `Open all ports on ${name}?`
                          }
                          onConfirm={async () => {
                            setLaunchTracker((p) => (p ? { ...p, openingPortsFor: name } : null));
                            try {
                              await api.manageLightsailPorts({
                                region: launchTracker.region,
                                instance_name: name,
                                op: 'open_all',
                              });
                              message.success(lang === 'zh' ? `${name} 已放行全部端口` : 'Opened all ports');
                            } catch (e: any) {
                              message.error(e.message);
                            } finally {
                              setLaunchTracker((p) => (p ? { ...p, openingPortsFor: null } : null));
                            }
                          }}
                        >
                          <Button
                            size="small"
                            danger
                            icon={<UnlockOutlined />}
                            loading={launchTracker.openingPortsFor === name}
                          >
                            {lang === 'zh' ? '放行全端口' : 'Open All Ports'}
                          </Button>
                        </Popconfirm>
                      </Space>
                    )
                  }
                >
                  <ProDescriptions
                    column={{ xs: 1, sm: 2 }}
                    size="small"
                    bordered
                    dataSource={{
                      ip: inst?.publicIpAddress || '-',
                      ipv6: inst?.ipv6Addresses?.[0] || '-',
                      user: launchTracker.isWindows ? 'Administrator' : sshUser,
                      password: launchTracker.password || '-',
                    }}
                    columns={[
                      {
                        title: 'IPv4',
                        dataIndex: 'ip',
                        render: (_, r) =>
                          r.ip !== '-' ? <Typography.Text copyable code>{r.ip}</Typography.Text> : '-',
                      },
                      {
                        title: 'IPv6',
                        dataIndex: 'ipv6',
                        render: (_, r) =>
                          r.ipv6 !== '-' ? <Typography.Text copyable code>{r.ipv6}</Typography.Text> : '-',
                      },
                      {
                        title: lang === 'zh' ? '用户名' : 'Username',
                        dataIndex: 'user',
                        render: (_, r) => <Typography.Text copyable code>{r.user}</Typography.Text>,
                      },
                      {
                        title: lang === 'zh' ? '登录密码' : 'Password',
                        dataIndex: 'password',
                        render: (_, r) =>
                          r.password !== '-' ? (
                            <Typography.Text copyable code>
                              {r.password}
                            </Typography.Text>
                          ) : (
                            <Typography.Text type="secondary">
                              {lang === 'zh' ? '使用区域默认私钥' : 'Default SSH Key'}
                            </Typography.Text>
                          ),
                      },
                    ]}
                  />
                  {ip && !launchTracker.isWindows && (
                    <div style={{ marginTop: 10 }}>
                      <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                        SSH:
                      </Typography.Text>
                      <Typography.Text copyable code>
                        {`ssh ${sshUser}@${ip}`}
                      </Typography.Text>
                    </div>
                  )}
                </ProCard>
              );
            })}
          </Space>
        )}
      </Modal>

      {/* Modal: Lightsail Connect / Download Default SSH Key / RDP Password */}
      <Modal
        open={accessOpen}
        onCancel={() => {
          accessRequest.current++;
          setAccessOpen(false);
          setAccessInfo(null);
        }}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 760}
        title={
          accessInfo
            ? lang === 'zh'
              ? `Lightsail 连接信息与密钥 (${accessInfo.instance_name})`
              : `Lightsail Connection & Key (${accessInfo.instance_name})`
            : lang === 'zh'
              ? '获取连接信息...'
              : 'Loading access details...'
        }
      >
        <ProCard loading={accessLoading} ghost>
          {accessInfo && (
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <ProDescriptions
                column={isMobile ? 1 : 2}
                bordered
                size="small"
                labelStyle={{ width: 96, whiteSpace: 'nowrap' }}
                dataSource={accessInfo}
                columns={[
                  {
                    title: lang === 'zh' ? '公网 IP' : 'Public IP',
                    dataIndex: 'ip_address',
                    render: (_, r) =>
                      r.ip_address ? <Typography.Text copyable code>{r.ip_address}</Typography.Text> : '-',
                  },
                  {
                    title: lang === 'zh' ? '登录用户名' : 'Username',
                    render: () => {
                      const primaryUser = accessInfo.saved_password
                        ? accessInfo.saved_username ||
                          (accessInfo.protocol === 'rdp' ? 'Administrator' : 'root')
                        : accessInfo.username;
                      return (
                        <Space wrap size={6}>
                          <Typography.Text copyable code>
                            {primaryUser}
                          </Typography.Text>
                          {accessInfo.saved_password &&
                            accessInfo.username &&
                            accessInfo.username !== primaryUser && (
                              <Tag style={{ margin: 0 }}>
                                {lang === 'zh'
                                  ? `私钥: ${accessInfo.username}`
                                  : `Key: ${accessInfo.username}`}
                              </Tag>
                            )}
                        </Space>
                      );
                    },
                  },
                  { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region' },
                  { title: lang === 'zh' ? '协议' : 'Protocol', dataIndex: 'protocol' },
                ]}
              />

              {accessInfo.saved_password && (
                <ProCard
                  bordered
                  title={
                    <Space size={8}>
                      <LockOutlined style={{ color: '#52c41a' }} />
                      <span>
                        {lang === 'zh'
                          ? '面板加密托管的登录密码（开机时设置）'
                          : 'Saved Login Password (Encrypted in Panel)'}
                      </span>
                    </Space>
                  }
                  extra={
                    <Button
                      type="primary"
                      size="small"
                      icon={<CopyOutlined />}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(accessInfo.saved_password);
                          message.success(lang === 'zh' ? '密码已复制到剪贴板' : 'Password copied');
                        } catch {
                          message.warning(lang === 'zh' ? '请展开密码后手动复制' : 'Please reveal and copy manually');
                        }
                      }}
                    >
                      {lang === 'zh' ? '复制密码' : 'Copy Password'}
                    </Button>
                  }
                >
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <div>
                      <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                        {lang === 'zh' ? '登录密码（点击右侧眼睛可明文查看）' : 'Password'}
                      </Typography.Text>
                      <Input.Password readOnly value={accessInfo.saved_password} />
                    </div>
                    {accessInfo.password_ssh_command && (
                      <div>
                        <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                          {lang === 'zh' ? '密码直连命令：' : 'SSH Command:'}
                        </Typography.Text>
                        <Typography.Text copyable={{ text: accessInfo.password_ssh_command }} code>
                          {accessInfo.password_ssh_command}
                        </Typography.Text>
                      </div>
                    )}
                  </Space>
                </ProCard>
              )}

              {accessInfo.password && (
                <Alert
                  type="success"
                  showIcon
                  message={lang === 'zh' ? 'AWS 默认 Windows Administrator 密码' : 'AWS Windows Administrator Password'}
                  description={<Typography.Text copyable code>{accessInfo.password}</Typography.Text>}
                />
              )}

              {accessInfo.protocol === 'ssh' && (
                <>
                  {accessInfo.default_private_key_pem && (
                    <ProCard
                      bordered
                      title={
                        accessInfo.saved_password
                          ? lang === 'zh'
                            ? '备用方式：使用 Lightsail 区域默认私钥连接'
                            : 'Alternative: Connect with Default Key Pair'
                          : lang === 'zh'
                            ? '方式一：使用 Lightsail 区域默认私钥连接（推荐）'
                            : 'Option 1: Connect with Default Key Pair'
                      }
                      extra={
                        <Button
                          type={accessInfo.saved_password ? 'default' : 'primary'}
                          icon={<DownloadOutlined />}
                          onClick={() =>
                            downloadPem(accessInfo.pem_filename, accessInfo.default_private_key_pem)
                          }
                        >
                          {lang === 'zh' ? `下载私钥 (${accessInfo.pem_filename})` : `Download ${accessInfo.pem_filename}`}
                        </Button>
                      }
                    >
                      <Space direction="vertical" size={8} style={{ width: '100%' }}>
                        <Typography.Text type="secondary">
                          {lang === 'zh'
                            ? '下载私钥后，Linux/macOS 请先 chmod 600，Windows 可直接用 PowerShell / Xshell / FinalShell 导入该 .pem 文件登录：'
                            : 'After downloading the .pem key, connect via SSH:'}
                        </Typography.Text>
                        <Typography.Text copyable={{ text: accessInfo.ssh_command }} code>
                          {accessInfo.ssh_command}
                        </Typography.Text>
                      </Space>
                    </ProCard>
                  )}

                  {!accessInfo.saved_password && (
                    <Alert
                      type="info"
                      showIcon
                      message={
                        lang === 'zh'
                          ? '如需将这台已创建的实例改为 root 密码登录，连上 SSH 后执行下方一键命令即可：'
                          : 'To enable root password SSH login on this existing instance, run after SSH login:'
                      }
                      description={
                        <Typography.Paragraph
                          copyable={{
                            text: `sudo bash -c 'echo "root:YourNewPass123!" | chpasswd && sed -i "s/^#\\?PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config.d/*.conf 2>/dev/null; printf "PermitRootLogin yes\\nPasswordAuthentication yes\\nKbdInteractiveAuthentication yes\\n" > /etc/ssh/sshd_config.d/00-awspanel.conf && (systemctl restart ssh || systemctl restart sshd)'`,
                          }}
                          style={{ marginBottom: 0 }}
                        >
                          <code>
                            {`sudo bash -c 'echo "root:YourNewPass123!" | chpasswd && sed -i "s/^#\\?PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config.d/*.conf 2>/dev/null; printf "PermitRootLogin yes\\nPasswordAuthentication yes\\nKbdInteractiveAuthentication yes\\n" > /etc/ssh/sshd_config.d/00-awspanel.conf && (systemctl restart ssh || systemctl restart sshd)'`}
                          </code>
                        </Typography.Paragraph>
                      }
                    />
                  )}
                </>
              )}
            </Space>
          )}
        </ProCard>
      </Modal>

      <Modal
        open={Boolean(portTarget)}
        onCancel={() => setPortTarget(null)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 860}
        title={lang === 'zh' ? `Lightsail 防火墙管理 (${portTarget})` : `Lightsail Firewall (${portTarget})`}
      >
        {portTarget && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
              <Space wrap>
                <Typography.Text type="secondary">
                  {lang === 'zh' ? '快捷放行：' : 'Quick Presets:'}
                </Typography.Text>
                {[
                  { label: '+ SSH (22)', port: 22, proto: 'tcp' },
                  { label: '+ HTTP (80)', port: 80, proto: 'tcp' },
                  { label: '+ HTTPS (443)', port: 443, proto: 'tcp' },
                  { label: '+ RDP (3389)', port: 3389, proto: 'tcp' },
                ].map((preset) => (
                  <Button
                    key={preset.port}
                    size="small"
                    loading={portLoading}
                    onClick={async () => {
                      setPortLoading(true);
                      try {
                        await api.manageLightsailPorts({
                          region,
                          instance_name: portTarget,
                          op: 'add_port',
                          from_port: preset.port,
                          to_port: preset.port,
                          protocol: preset.proto,
                          cidr: 'both',
                        });
                        message.success(`${preset.label} OK`);
                        await loadLightsailPorts(portTarget);
                      } catch (e: any) {
                        message.error(e.message);
                      } finally {
                        setPortLoading(false);
                      }
                    }}
                  >
                    {preset.label}
                  </Button>
                ))}
              </Space>

              <Space>
                <Button
                  icon={<ReloadOutlined />}
                  loading={portLoading}
                  onClick={() => loadLightsailPorts(portTarget)}
                >
                  {lang === 'zh' ? '刷新' : 'Refresh'}
                </Button>
                <Popconfirm
                  title={
                    lang === 'zh'
                      ? '一键放行该 Lightsail 实例的全部端口 (0-65535 ALL)？'
                      : 'Open all ports (0-65535 ALL)?'
                  }
                  onConfirm={async () => {
                    setPortLoading(true);
                    try {
                      await api.manageLightsailPorts({
                        region,
                        instance_name: portTarget,
                        op: 'open_all',
                      });
                      message.success(lang === 'zh' ? '已一键放行全部端口' : 'Opened all ports');
                      await loadLightsailPorts(portTarget);
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setPortLoading(false);
                    }
                  }}
                >
                  <Button type="primary" danger loading={portLoading}>
                    {lang === 'zh' ? '一键放行全部端口' : 'Open All Ports'}
                  </Button>
                </Popconfirm>
              </Space>
            </Space>

            <ProCard bordered title={lang === 'zh' ? '追加放行固定端口 / 端口段（不覆盖已有规则）' : 'Add Port Rule'}>
              <ProForm
                form={lsFwForm}
                layout={isMobile ? 'vertical' : 'inline'}
                initialValues={{ protocol: 'tcp', from_port: 8080, to_port: 8080, cidr: 'both' }}
                submitter={{
                  searchConfig: { submitText: lang === 'zh' ? '添加规则' : 'Add Rule' },
                  resetButtonProps: { style: { display: 'none' } },
                  submitButtonProps: { loading: portLoading, icon: <PlusOutlined /> },
                }}
                onFinish={async (vals: any) => {
                  setPortLoading(true);
                  try {
                    await api.manageLightsailPorts({
                      region,
                      instance_name: portTarget,
                      op: 'add_port',
                      from_port: Number(vals.from_port),
                      to_port: Number(vals.to_port || vals.from_port),
                      protocol: vals.protocol,
                      cidr: vals.cidr || 'both',
                    });
                    message.success(lang === 'zh' ? '端口规则已添加' : 'Port rule added');
                    await loadLightsailPorts(portTarget);
                  } catch (e: any) {
                    message.error(e.message);
                  } finally {
                    setPortLoading(false);
                  }
                }}
              >
                <ProFormSelect
                  name="protocol"
                  label={lang === 'zh' ? '协议' : 'Proto'}
                  width="xs"
                  options={[
                    { label: 'TCP', value: 'tcp' },
                    { label: 'UDP', value: 'udp' },
                    { label: 'ALL', value: 'all' },
                    { label: 'ICMP', value: 'icmp' },
                  ]}
                />
                <ProFormDigit name="from_port" label={lang === 'zh' ? '起始端口' : 'From'} width="xs" min={0} max={65535} />
                <ProFormDigit name="to_port" label={lang === 'zh' ? '结束端口' : 'To'} width="xs" min={0} max={65535} />
                <ProFormText name="cidr" label={lang === 'zh' ? '来源' : 'CIDR'} width="sm" placeholder="both / 0.0.0.0/0 / IP" />
              </ProForm>
            </ProCard>

            <ProTable
              rowKey={(r: any) =>
                `${r.protocol}-${r.fromPort}-${r.toPort}-${(r.cidrs || []).join(',')}-${(r.ipv6Cidrs || []).join(',')}`
              }
              size="small"
              loading={portLoading}
              search={false}
              options={false}
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={portStates}
              columns={[
                {
                  title: lang === 'zh' ? '协议' : 'Protocol',
                  dataIndex: 'protocol',
                  width: 90,
                  render: (_, r: any) => (
                    <Tag color={r.protocol === 'all' ? 'volcano' : 'blue'}>
                      {String(r.protocol || '').toUpperCase()}
                    </Tag>
                  ),
                },
                {
                  title: lang === 'zh' ? '端口范围' : 'Port Range',
                  width: 130,
                  render: (_, r: any) =>
                    r.fromPort === r.toPort ? (
                      <Tag>{r.fromPort}</Tag>
                    ) : (
                      <Tag>{`${r.fromPort} - ${r.toPort}`}</Tag>
                    ),
                },
                {
                  title: 'IPv4 CIDR',
                  render: (_, r: any) =>
                    r.cidrs?.length ? r.cidrs.map((c: string) => <Tag key={c}>{c}</Tag>) : '-',
                },
                {
                  title: 'IPv6 CIDR',
                  render: (_, r: any) =>
                    r.ipv6Cidrs?.length
                      ? r.ipv6Cidrs.map((c: string) => (
                          <Tag color="purple" key={c}>
                            {c}
                          </Tag>
                        ))
                      : '-',
                },
                {
                  title: lang === 'zh' ? '操作' : 'Action',
                  valueType: 'option',
                  width: 80,
                  render: (_, r: any) => [
                    <Popconfirm
                      key="del"
                      title={lang === 'zh' ? '确认关闭该端口规则？' : 'Close this port rule?'}
                      onConfirm={async () => {
                        setPortLoading(true);
                        try {
                          await api.manageLightsailPorts({
                            region,
                            instance_name: portTarget,
                            op: 'close_port',
                            from_port: r.fromPort,
                            to_port: r.toPort,
                            protocol: r.protocol,
                          });
                          message.success(lang === 'zh' ? '端口规则已关闭' : 'Port rule closed');
                          await loadLightsailPorts(portTarget);
                        } catch (e: any) {
                          message.error(e.message);
                        } finally {
                          setPortLoading(false);
                        }
                      }}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>,
                  ],
                },
              ]}
            />
          </Space>
        )}
      </Modal>
    </>
  );
};
