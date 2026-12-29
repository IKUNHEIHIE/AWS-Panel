// Azure public cloud region IDs stay unchanged in requests and searches.
const regions: Record<string, string> = {
  eastasia: 'HK 东亚（香港）',
  southeastasia: 'SG 东南亚（新加坡）',
  southeastasia3: 'MY 东南亚 3（士乃）',
  japaneast: 'JP 日本东部（东京）',
  japanwest: 'JP 日本西部（大阪）',
  koreacentral: 'KR 韩国中部（首尔）',
  koreasouth: 'KR 韩国南部（釜山）',
  taiwannorth: 'TW 台湾北部（台北）',
  taiwannorthwest: 'TW 台湾西北部',
  indonesiacentral: 'ID 印度尼西亚中部（雅加达）',
  malaysiawest: 'MY 马来西亚西部（吉隆坡）',
  malaysiasouth: 'MY 马来西亚南部',
  centralindia: 'IN 印度中部（浦那）',
  southindia: 'IN 印度南部（金奈）',
  westindia: 'IN 印度西部（孟买）',
  indiasouthcentral: 'IN 印度中南部（海得拉巴）',
  jioindiacentral: 'IN 印度中部（Jio）',
  jioindiawest: 'IN 印度西部（Jio）',
  australiaeast: 'AU 澳大利亚东部（悉尼）',
  australiasoutheast: 'AU 澳大利亚东南部（墨尔本）',
  australiacentral: 'AU 澳大利亚中部（堪培拉）',
  australiacentral2: 'AU 澳大利亚中部 2（堪培拉）',
  newzealandnorth: 'NZ 新西兰北部（奥克兰）',
  eastus: 'US 美国东部（弗吉尼亚州）',
  eastus2: 'US 美国东部 2（弗吉尼亚州）',
  westus: 'US 美国西部（加利福尼亚州）',
  westus2: 'US 美国西部 2（华盛顿州）',
  westus3: 'US 美国西部 3（凤凰城）',
  centralus: 'US 美国中部（爱荷华州）',
  northcentralus: 'US 美国中北部（伊利诺伊州）',
  southcentralus: 'US 美国中南部（得克萨斯州）',
  westcentralus: 'US 美国中西部（怀俄明州）',
  canadacentral: 'CA 加拿大中部（多伦多）',
  canadaeast: 'CA 加拿大东部（魁北克）',
  brazilsouth: 'BR 巴西南部（圣保罗）',
  brazilsoutheast: 'BR 巴西东南部（里约热内卢）',
  mexicocentral: 'MX 墨西哥中部（克雷塔罗）',
  chilecentral: 'CL 智利中部（圣地亚哥）',
  northeurope: 'IE 北欧（爱尔兰）',
  westeurope: 'NL 西欧（荷兰）',
  uksouth: 'GB 英国南部（伦敦）',
  ukwest: 'GB 英国西部（加的夫）',
  francecentral: 'FR 法国中部（巴黎）',
  francesouth: 'FR 法国南部（马赛）',
  germanynorth: 'DE 德国北部（柏林）',
  germanywestcentral: 'DE 德国中西部（法兰克福）',
  italynorth: 'IT 意大利北部（米兰）',
  swedencentral: 'SE 瑞典中部（耶夫勒）',
  swedensouth: 'SE 瑞典南部',
  norwayeast: 'NO 挪威东部',
  norwaywest: 'NO 挪威西部',
  polandcentral: 'PL 波兰中部（华沙）',
  spaincentral: 'ES 西班牙中部（马德里）',
  switzerlandnorth: 'CH 瑞士北部（苏黎世）',
  switzerlandwest: 'CH 瑞士西部（日内瓦）',
  austriaeast: 'AT 奥地利东部（维也纳）',
  belgiumcentral: 'BE 比利时中部（布鲁塞尔）',
  denmarkeast: 'DK 丹麦东部（哥本哈根）',
  uaecentral: 'AE 阿联酋中部（阿布扎比）',
  uaenorth: 'AE 阿联酋北部（迪拜）',
  israelcentral: 'IL 以色列中部',
  qatarcentral: 'QA 卡塔尔中部（多哈）',
  saudiarabiaeast: 'SA 沙特阿拉伯东部（达曼）',
  southafricanorth: 'ZA 南非北部（约翰内斯堡）',
  southafricawest: 'ZA 南非西部（开普敦）',
};

export function shortRegionName(code: string, zh: boolean) {
  return (zh && regions[code.toLowerCase()]) || code;
}

export function regionName(code: string, zh: boolean, fallback?: string) {
  const name = zh && code && regions[code.toLowerCase()];
  return name
    ? name + ' (' + code + ')'
    : fallback && fallback !== code
      ? fallback + ' · ' + code
      : code;
}

export function sizeName(name: string, zh: boolean) {
  if (!zh || !name) return name;
  const series = name.match(/^(?:Standard|Basic)_([A-Z])/)?.[1];
  const types: Record<string, string> = {
    A: '入门级',
    B: '突发型',
    D: '通用型',
    E: '内存优化型',
    F: '计算优化型',
    L: '存储优化型',
    M: '内存优化型',
    N: 'GPU 加速型',
    H: '高性能计算型',
  };
  return series && types[series] ? name + ' · ' + types[series] : name;
}
