import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { StarFilled, StarOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { SelectProps } from 'antd';
import { api, formatRegionLabel } from './api';
import type { RegionInfo } from './types';

export type FavoriteKind =
  | 'regions'
  | 'ec2_instance_types'
  | 'lightsail_bundles'
  | 'lightsail_blueprints';

export type FavoritesMap = Record<FavoriteKind, string[]>;

const STORAGE_KEY = 'awspanel_favorites_v1';
const LEGACY_REGION_STORAGE_KEY = 'awspanel_favorite_regions';

const EMPTY_FAVORITES: FavoritesMap = {
  regions: [],
  ec2_instance_types: [],
  lightsail_bundles: [],
  lightsail_blueprints: [],
};

interface FavoritesContextValue {
  favoritesMap: FavoritesMap;
  getFavorites: (kind: FavoriteKind) => string[];
  isFavoriteItem: (kind: FavoriteKind, value: string) => boolean;
  toggleFavoriteItem: (kind: FavoriteKind, value: string) => void;
}

const FavoritesContext = createContext<FavoritesContextValue>({
  favoritesMap: EMPTY_FAVORITES,
  getFavorites: () => [],
  isFavoriteItem: () => false,
  toggleFavoriteItem: () => {},
});

function sanitizeStringArray(arr: unknown): string[] {
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

function readLocalFavorites(): FavoritesMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        regions: sanitizeStringArray(parsed?.regions),
        ec2_instance_types: sanitizeStringArray(parsed?.ec2_instance_types),
        lightsail_bundles: sanitizeStringArray(parsed?.lightsail_bundles),
        lightsail_blueprints: sanitizeStringArray(parsed?.lightsail_blueprints),
      };
    }
    const legacyRaw = localStorage.getItem(LEGACY_REGION_STORAGE_KEY);
    if (legacyRaw) {
      return {
        ...EMPTY_FAVORITES,
        regions: sanitizeStringArray(JSON.parse(legacyRaw)),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { ...EMPTY_FAVORITES };
}

function persistLocalFavorites(next: FavoritesMap) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    localStorage.setItem(LEGACY_REGION_STORAGE_KEY, JSON.stringify(next.regions));
  } catch {
    // ignore storage quota errors
  }
}

export const RegionFavoritesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [favoritesMap, setFavoritesMap] = useState<FavoritesMap>(() => readLocalFavorites());

  useEffect(() => {
    let active = true;
    api
      .getFavorites()
      .then((res) => {
        if (!active || !res) return;
        const normalized: FavoritesMap = {
          regions: sanitizeStringArray(res.regions),
          ec2_instance_types: sanitizeStringArray(res.ec2_instance_types),
          lightsail_bundles: sanitizeStringArray(res.lightsail_bundles),
          lightsail_blueprints: sanitizeStringArray(res.lightsail_blueprints),
        };
        setFavoritesMap(normalized);
        persistLocalFavorites(normalized);
      })
      .catch(() => {
        // Keep local fallback if network temporarily fails
      });
    return () => {
      active = false;
    };
  }, []);

  const getFavorites = useCallback(
    (kind: FavoriteKind) => favoritesMap[kind] || [],
    [favoritesMap]
  );

  const isFavoriteItem = useCallback(
    (kind: FavoriteKind, value: string) => (favoritesMap[kind] || []).includes(value),
    [favoritesMap]
  );

  const toggleFavoriteItem = useCallback((kind: FavoriteKind, value: string) => {
    if (!value) return;
    setFavoritesMap((prev) => {
      const cur = prev[kind] || [];
      const exists = cur.includes(value);
      const nextList = exists ? cur.filter((x) => x !== value) : [...cur, value];
      const nextMap: FavoritesMap = { ...prev, [kind]: nextList };
      persistLocalFavorites(nextMap);
      api.setFavorites(kind, nextList).catch(() => {
        // best-effort sync to server store
      });
      return nextMap;
    });
  }, []);

  const value = useMemo(
    () => ({ favoritesMap, getFavorites, isFavoriteItem, toggleFavoriteItem }),
    [favoritesMap, getFavorites, isFavoriteItem, toggleFavoriteItem]
  );

  return <FavoritesContext.Provider value={value}>{children}</FavoritesContext.Provider>;
};

export function useFavorites() {
  return useContext(FavoritesContext);
}

export function useRegionFavorites() {
  const { getFavorites, isFavoriteItem, toggleFavoriteItem } = useContext(FavoritesContext);
  const favorites = getFavorites('regions');
  const isFavorite = useCallback((code: string) => isFavoriteItem('regions', code), [isFavoriteItem]);
  const toggleFavorite = useCallback(
    (code: string) => toggleFavoriteItem('regions', code),
    [toggleFavoriteItem]
  );
  return { favorites, isFavorite, toggleFavorite };
}

export interface SimpleSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface GroupedSelectOption {
  label: string;
  options: SimpleSelectOption[];
}

function useFavoriteSelectRenderers(kind: FavoriteKind, lang: 'zh' | 'en') {
  const { isFavoriteItem, toggleFavoriteItem } = useContext(FavoritesContext);

  const filterOption: NonNullable<SelectProps<string>['filterOption']> = useCallback(
    (input: string, option: any) => {
      if (!option || 'options' in option) return false;
      const q = input.trim().toLowerCase();
      if (!q) return true;
      const label = String(option.label ?? '').toLowerCase();
      const val = String(option.value ?? '').toLowerCase();
      return label.includes(q) || val.includes(q);
    },
    []
  );

  const optionRender: NonNullable<SelectProps<string>['optionRender']> = useCallback(
    (option: any) => {
      const val = String(option.data?.value ?? option.value ?? '');
      const fav = isFavoriteItem(kind, val);
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            width: '100%',
          }}
        >
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flex: 1,
            }}
          >
            {option.label}
          </span>
          <Tooltip
            title={
              fav
                ? lang === 'zh'
                  ? '取消收藏'
                  : 'Remove favorite'
                : lang === 'zh'
                  ? '收藏并置顶'
                  : 'Favorite & pin to top'
            }
            placement="left"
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
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (val) toggleFavoriteItem(kind, val);
              }}
              style={{ width: 24, height: 24, minWidth: 24, padding: 0, flexShrink: 0 }}
            />
          </Tooltip>
        </div>
      );
    },
    [kind, isFavoriteItem, toggleFavoriteItem, lang]
  );

  return { filterOption, optionRender };
}

/**
 * Reusable favorite-star Select props for any flat list of options
 * (e.g., AWS Regions, Lightsail Blueprints, Lightsail Bundles).
 */
export function useFavoriteSelectProps(
  kind: FavoriteKind,
  items: SimpleSelectOption[],
  lang: 'zh' | 'en',
  otherGroupLabel?: string
): Pick<SelectProps<string>, 'options' | 'showSearch' | 'filterOption' | 'optionRender'> {
  const { getFavorites } = useContext(FavoritesContext);
  const favorites = getFavorites(kind);
  const { filterOption, optionRender } = useFavoriteSelectRenderers(kind, lang);

  const options = useMemo(() => {
    const byVal = new Map<string, SimpleSelectOption>();
    items.forEach((item) => byVal.set(item.value, item));

    const favItems = favorites
      .map((val) => byVal.get(val))
      .filter((x): x is SimpleSelectOption => Boolean(x));

    if (favItems.length === 0) {
      return items;
    }

    const favSet = new Set(favItems.map((i) => i.value));
    const restItems = items.filter((item) => !favSet.has(item.value));

    const groups: GroupedSelectOption[] = [
      {
        label: lang === 'zh' ? `已收藏 (${favItems.length})` : `Favorites (${favItems.length})`,
        options: favItems,
      },
    ];
    if (restItems.length > 0) {
      groups.push({
        label: otherGroupLabel || (lang === 'zh' ? '其他选项' : 'Others'),
        options: restItems,
      });
    }
    return groups;
  }, [items, favorites, lang, otherGroupLabel]);

  return {
    options,
    showSearch: true,
    filterOption,
    optionRender,
  };
}

/**
 * Reusable favorite-star Select props for already-grouped options
 * (e.g., EC2 Instance Types grouped by T/M/C/R/GPU family).
 */
export function useGroupedFavoriteSelectProps(
  kind: FavoriteKind,
  groups: GroupedSelectOption[],
  lang: 'zh' | 'en'
): Pick<SelectProps<string>, 'options' | 'showSearch' | 'filterOption' | 'optionRender'> {
  const { getFavorites } = useContext(FavoritesContext);
  const favorites = getFavorites(kind);
  const { filterOption, optionRender } = useFavoriteSelectRenderers(kind, lang);

  const options = useMemo(() => {
    const byVal = new Map<string, SimpleSelectOption>();
    for (const g of groups) {
      for (const item of g.options) {
        byVal.set(item.value, item);
      }
    }

    const favItems = favorites
      .map((val) => byVal.get(val))
      .filter((x): x is SimpleSelectOption => Boolean(x));

    if (favItems.length === 0) {
      return groups;
    }

    const favSet = new Set(favItems.map((i) => i.value));
    const restGroups: GroupedSelectOption[] = [];
    for (const g of groups) {
      const remaining = g.options.filter((item) => !favSet.has(item.value));
      if (remaining.length > 0) {
        restGroups.push({ label: g.label, options: remaining });
      }
    }

    return [
      {
        label: lang === 'zh' ? `已收藏 (${favItems.length})` : `Favorites (${favItems.length})`,
        options: favItems,
      },
      ...restGroups,
    ];
  }, [groups, favorites, lang]);

  return {
    options,
    showSearch: true,
    filterOption,
    optionRender,
  };
}

export function useRegionSelectProps(
  regions: RegionInfo[],
  lang: 'zh' | 'en'
): Pick<SelectProps<string>, 'options' | 'showSearch' | 'filterOption' | 'optionRender'> {
  const items = useMemo<SimpleSelectOption[]>(
    () =>
      regions.map((r) => ({
        value: r.code,
        label: formatRegionLabel(r, lang),
      })),
    [regions, lang]
  );

  return useFavoriteSelectProps(
    'regions',
    items,
    lang,
    lang === 'zh' ? '其他地区' : 'Other Regions'
  );
}
