use crate::models::{InstanceTypeInfo, OsInfo, RegionInfo};

pub fn all_regions() -> Vec<RegionInfo> {
    vec![
        RegionInfo { code: "ap-southeast-1", flag: "🇸🇬", name_en: "Asia Pacific (Singapore)", name_zh: "亚太地区 (新加坡)", popular: true, lightsail: true },
        RegionInfo { code: "us-east-1", flag: "🇺🇸", name_en: "US East (N. Virginia)", name_zh: "美国东部 (弗吉尼亚)", popular: true, lightsail: true },
        RegionInfo { code: "us-east-2", flag: "🇺🇸", name_en: "US East (Ohio)", name_zh: "美国东部 (俄亥俄)", popular: true, lightsail: true },
        RegionInfo { code: "us-west-1", flag: "🇺🇸", name_en: "US West (N. California)", name_zh: "美国西部 (加利福尼亚)", popular: true, lightsail: false },
        RegionInfo { code: "us-west-2", flag: "🇺🇸", name_en: "US West (Oregon)", name_zh: "美国西部 (俄勒冈)", popular: true, lightsail: true },
        RegionInfo { code: "ap-northeast-1", flag: "🇯🇵", name_en: "Asia Pacific (Tokyo)", name_zh: "亚太地区 (东京)", popular: true, lightsail: true },
        RegionInfo { code: "ap-northeast-2", flag: "🇰🇷", name_en: "Asia Pacific (Seoul)", name_zh: "亚太地区 (首尔)", popular: true, lightsail: true },
        RegionInfo { code: "ap-northeast-3", flag: "🇯🇵", name_en: "Asia Pacific (Osaka)", name_zh: "亚太地区 (大阪)", popular: false, lightsail: false },
        RegionInfo { code: "ap-east-1", flag: "🇭🇰", name_en: "Asia Pacific (Hong Kong)", name_zh: "亚太地区 (香港)", popular: true, lightsail: false },
        RegionInfo { code: "ap-east-2", flag: "🇹🇼", name_en: "Asia Pacific (Taipei)", name_zh: "亚太地区 (台北)", popular: false, lightsail: false },
        RegionInfo { code: "ap-southeast-2", flag: "🇦🇺", name_en: "Asia Pacific (Sydney)", name_zh: "亚太地区 (悉尼)", popular: false, lightsail: true },
        RegionInfo { code: "ap-southeast-3", flag: "🇮🇩", name_en: "Asia Pacific (Jakarta)", name_zh: "亚太地区 (雅加达)", popular: false, lightsail: true },
        RegionInfo { code: "ap-southeast-4", flag: "🇦🇺", name_en: "Asia Pacific (Melbourne)", name_zh: "亚太地区 (墨尔本)", popular: false, lightsail: false },
        RegionInfo { code: "ap-southeast-5", flag: "🇲🇾", name_en: "Asia Pacific (Malaysia)", name_zh: "亚太地区 (马来西亚)", popular: false, lightsail: false },
        RegionInfo { code: "ap-southeast-7", flag: "🇹🇭", name_en: "Asia Pacific (Thailand)", name_zh: "亚太地区 (泰国)", popular: false, lightsail: false },
        RegionInfo { code: "ap-south-1", flag: "🇮🇳", name_en: "Asia Pacific (Mumbai)", name_zh: "亚太地区 (孟买)", popular: false, lightsail: true },
        RegionInfo { code: "ap-south-2", flag: "🇮🇳", name_en: "Asia Pacific (Hyderabad)", name_zh: "亚太地区 (海得拉巴)", popular: false, lightsail: false },
        RegionInfo { code: "eu-west-1", flag: "🇮🇪", name_en: "Europe (Ireland)", name_zh: "欧洲 (爱尔兰)", popular: true, lightsail: true },
        RegionInfo { code: "eu-west-2", flag: "🇬🇧", name_en: "Europe (London)", name_zh: "欧洲 (伦敦)", popular: true, lightsail: true },
        RegionInfo { code: "eu-west-3", flag: "🇫🇷", name_en: "Europe (Paris)", name_zh: "欧洲 (巴黎)", popular: false, lightsail: true },
        RegionInfo { code: "eu-central-1", flag: "🇩🇪", name_en: "Europe (Frankfurt)", name_zh: "欧洲 (法兰克福)", popular: true, lightsail: true },
        RegionInfo { code: "eu-central-2", flag: "🇨🇭", name_en: "Europe (Zurich)", name_zh: "欧洲 (苏黎世)", popular: false, lightsail: false },
        RegionInfo { code: "eu-north-1", flag: "🇸🇪", name_en: "Europe (Stockholm)", name_zh: "欧洲 (斯德哥尔摩)", popular: false, lightsail: true },
        RegionInfo { code: "eu-south-1", flag: "🇮🇹", name_en: "Europe (Milan)", name_zh: "欧洲 (米兰)", popular: false, lightsail: false },
        RegionInfo { code: "eu-south-2", flag: "🇪🇸", name_en: "Europe (Spain)", name_zh: "欧洲 (西班牙)", popular: false, lightsail: false },
        RegionInfo { code: "ca-central-1", flag: "🇨🇦", name_en: "Canada (Central)", name_zh: "加拿大 (中部)", popular: false, lightsail: true },
        RegionInfo { code: "ca-west-1", flag: "🇨🇦", name_en: "Canada West (Calgary)", name_zh: "加拿大西部 (卡尔加里)", popular: false, lightsail: false },
        RegionInfo { code: "sa-east-1", flag: "🇧🇷", name_en: "South America (São Paulo)", name_zh: "南美洲 (圣保罗)", popular: false, lightsail: false },
        RegionInfo { code: "me-south-1", flag: "🇧🇭", name_en: "Middle East (Bahrain)", name_zh: "中东 (巴林)", popular: false, lightsail: false },
        RegionInfo { code: "me-central-1", flag: "🇦🇪", name_en: "Middle East (UAE)", name_zh: "中东 (阿联酋)", popular: false, lightsail: false },
        RegionInfo { code: "il-central-1", flag: "🇮🇱", name_en: "Israel (Tel Aviv)", name_zh: "以色列 (特拉维夫)", popular: false, lightsail: false },
        RegionInfo { code: "af-south-1", flag: "🇿🇦", name_en: "Africa (Cape Town)", name_zh: "非洲 (开普敦)", popular: false, lightsail: false },
        RegionInfo { code: "mx-central-1", flag: "🇲🇽", name_en: "Mexico (Central)", name_zh: "墨西哥 (中部)", popular: false, lightsail: false },
        RegionInfo { code: "us-gov-west-1", flag: "🇺🇸", name_en: "AWS GovCloud (US-West)", name_zh: "美国政府云 (西部)", popular: false, lightsail: false },
    ]
}

pub fn all_os() -> Vec<OsInfo> {
    vec![
        OsInfo { id: "ubuntu-24.04", name: "Ubuntu 24.04 LTS", family: "linux", default_user: "ubuntu", min_disk_gb: 8 },
        OsInfo { id: "ubuntu-22.04", name: "Ubuntu 22.04 LTS", family: "linux", default_user: "ubuntu", min_disk_gb: 8 },
        OsInfo { id: "ubuntu-20.04", name: "Ubuntu 20.04 LTS", family: "linux", default_user: "ubuntu", min_disk_gb: 8 },
        OsInfo { id: "debian-13", name: "Debian 13", family: "linux", default_user: "admin", min_disk_gb: 8 },
        OsInfo { id: "debian-12", name: "Debian 12", family: "linux", default_user: "admin", min_disk_gb: 8 },
        OsInfo { id: "debian-11", name: "Debian 11", family: "linux", default_user: "admin", min_disk_gb: 8 },
        OsInfo { id: "debian-10", name: "Debian 10", family: "linux", default_user: "admin", min_disk_gb: 8 },
        OsInfo { id: "al2023", name: "Amazon Linux 2023", family: "linux", default_user: "ec2-user", min_disk_gb: 8 },
        OsInfo { id: "al2", name: "Amazon Linux 2", family: "linux", default_user: "ec2-user", min_disk_gb: 8 },
        OsInfo { id: "centos-7", name: "CentOS 7.9", family: "linux", default_user: "centos", min_disk_gb: 8 },
        OsInfo { id: "rhel-9", name: "RHEL 9", family: "linux", default_user: "ec2-user", min_disk_gb: 10 },
        OsInfo { id: "rhel-8", name: "RHEL 8", family: "linux", default_user: "ec2-user", min_disk_gb: 10 },
        OsInfo { id: "win-2025-en", name: "Windows Server 2025 (EN)", family: "windows", default_user: "Administrator", min_disk_gb: 30 },
        OsInfo { id: "win-2025-zh", name: "Windows Server 2025 (中文)", family: "windows", default_user: "Administrator", min_disk_gb: 30 },
        OsInfo { id: "win-2022-en", name: "Windows Server 2022 (EN)", family: "windows", default_user: "Administrator", min_disk_gb: 30 },
        OsInfo { id: "win-2022-zh", name: "Windows Server 2022 (中文)", family: "windows", default_user: "Administrator", min_disk_gb: 30 },
    ]
}

/// Returns (owner_id, name_pattern) for DescribeImages lookup
pub fn ami_filter_for_os(os_id: &str, arch: &str) -> (&'static str, String) {
    let deb_arch = if arch == "arm64" { "arm64" } else { "amd64" };
    let rhel_arch = if arch == "arm64" { "arm64" } else { "x86_64" };
    match os_id {
        "ubuntu-24.04" => ("099720109477", format!("ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-{deb_arch}-server-*")),
        "ubuntu-22.04" => ("099720109477", format!("ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-{deb_arch}-server-*")),
        "ubuntu-20.04" => ("099720109477", format!("ubuntu/images/hvm-ssd/ubuntu-focal-20.04-{deb_arch}-server-*")),
        "debian-13" => ("136693071363", format!("debian-13-{deb_arch}-*")),
        "debian-12" => ("136693071363", format!("debian-12-{deb_arch}-*")),
        "debian-11" => ("136693071363", format!("debian-11-{deb_arch}-*")),
        "debian-10" => ("136693071363", format!("debian-10-{deb_arch}-*")),
        "al2023" => ("137112412989", format!("al2023-ami-2023*-kernel-*-{rhel_arch}")),
        "al2" => ("137112412989", format!("amzn2-ami-hvm-2.0.*-{rhel_arch}-gp2")),
        "centos-7" => ("125523088429", format!("CentOS 7.9.* {rhel_arch}")),
        "rhel-9" => ("309956199498", format!("RHEL-9.*_HVM-*-{rhel_arch}-*-Hourly2-GP3")),
        "rhel-8" => ("309956199498", format!("RHEL-8.*_HVM-*-{rhel_arch}-*-Hourly2-GP2")),
        "win-2025-en" => ("801119661308", "Windows_Server-2025-English-Full-Base-*".to_string()),
        "win-2025-zh" => ("801119661308", "Windows_Server-2025-Chinese_Simplified-Full-Base-*".to_string()),
        "win-2022-en" => ("801119661308", "Windows_Server-2022-English-Full-Base-*".to_string()),
        "win-2022-zh" => ("801119661308", "Windows_Server-2022-Chinese_Simplified-Full-Base-*".to_string()),
        _ => ("099720109477", format!("ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-{deb_arch}-server-*")),
    }
}

pub fn infer_arch_for_instance_type(instance_type: &str) -> &'static str {
    let family = instance_type.split('.').next().unwrap_or("");
    // Graviton ARM64 families typically contain 'g' after the generation digit (t4g, m6g, m7g, c6g, c7g, r6g, r7g, a1, im4gn, is4gen, hpc7g)
    if family == "a1"
        || family.starts_with("t4g")
        || family.starts_with("t9g")
        || family.starts_with("c6g")
        || family.starts_with("c7g")
        || family.starts_with("c8g")
        || family.starts_with("m6g")
        || family.starts_with("m7g")
        || family.starts_with("m8g")
        || family.starts_with("r6g")
        || family.starts_with("r7g")
        || family.starts_with("r8g")
        || family.starts_with("x2gd")
        || family.starts_with("im4gn")
        || family.starts_with("is4gen")
        || family.starts_with("hpc7g")
    {
        "arm64"
    } else {
        "x86_64"
    }
}

pub fn default_instance_types() -> Vec<InstanceTypeInfo> {
    let raw: &[(&str, u32, f64, &str, &str)] = &[
        ("t2.nano", 1, 0.5, "Low to Moderate", "x86_64"),
        ("t2.micro", 1, 1.0, "Low to Moderate", "x86_64"),
        ("t2.small", 1, 2.0, "Low to Moderate", "x86_64"),
        ("t2.medium", 2, 4.0, "Low to Moderate", "x86_64"),
        ("t2.large", 2, 8.0, "Low to Moderate", "x86_64"),
        ("t2.xlarge", 4, 16.0, "Moderate", "x86_64"),
        ("t2.2xlarge", 8, 32.0, "Moderate", "x86_64"),
        ("t3.nano", 2, 0.5, "Up to 5 Gbps", "x86_64"),
        ("t3.micro", 2, 1.0, "Up to 5 Gbps", "x86_64"),
        ("t3.small", 2, 2.0, "Up to 5 Gbps", "x86_64"),
        ("t3.medium", 2, 4.0, "Up to 5 Gbps", "x86_64"),
        ("t3.large", 2, 8.0, "Up to 5 Gbps", "x86_64"),
        ("t3.xlarge", 4, 16.0, "Up to 5 Gbps", "x86_64"),
        ("t3.2xlarge", 8, 32.0, "Up to 5 Gbps", "x86_64"),
        ("t3a.nano", 2, 0.5, "Up to 5 Gbps", "x86_64"),
        ("t3a.micro", 2, 1.0, "Up to 5 Gbps", "x86_64"),
        ("t3a.small", 2, 2.0, "Up to 5 Gbps", "x86_64"),
        ("t3a.medium", 2, 4.0, "Up to 5 Gbps", "x86_64"),
        ("t3a.large", 2, 8.0, "Up to 5 Gbps", "x86_64"),
        ("t4g.nano", 2, 0.5, "Up to 5 Gbps", "arm64"),
        ("t4g.micro", 2, 1.0, "Up to 5 Gbps", "arm64"),
        ("t4g.small", 2, 2.0, "Up to 5 Gbps", "arm64"),
        ("t4g.medium", 2, 4.0, "Up to 5 Gbps", "arm64"),
        ("t4g.large", 2, 8.0, "Up to 5 Gbps", "arm64"),
        ("c5.large", 2, 4.0, "Up to 10 Gbps", "x86_64"),
        ("c5.xlarge", 4, 8.0, "Up to 10 Gbps", "x86_64"),
        ("c5.2xlarge", 8, 16.0, "Up to 10 Gbps", "x86_64"),
        ("c5.4xlarge", 16, 32.0, "Up to 10 Gbps", "x86_64"),
        ("c5n.large", 2, 5.25, "Up to 25 Gbps", "x86_64"),
        ("c5n.xlarge", 4, 10.5, "Up to 25 Gbps", "x86_64"),
        ("c6i.large", 2, 4.0, "Up to 12.5 Gbps", "x86_64"),
        ("c6i.xlarge", 4, 8.0, "Up to 12.5 Gbps", "x86_64"),
        ("c6i.2xlarge", 8, 16.0, "Up to 12.5 Gbps", "x86_64"),
        ("c6g.medium", 1, 2.0, "Up to 10 Gbps", "arm64"),
        ("c6g.large", 2, 4.0, "Up to 10 Gbps", "arm64"),
        ("c7i.large", 2, 4.0, "Up to 12.5 Gbps", "x86_64"),
        ("c7i-flex.large", 2, 4.0, "Up to 12.5 Gbps", "x86_64"),
        ("c7i.xlarge", 4, 8.0, "Up to 12.5 Gbps", "x86_64"),
        ("c7g.medium", 1, 2.0, "Up to 12.5 Gbps", "arm64"),
        ("c7g.large", 2, 4.0, "Up to 12.5 Gbps", "arm64"),
        ("m5.large", 2, 8.0, "Up to 10 Gbps", "x86_64"),
        ("m5.xlarge", 4, 16.0, "Up to 10 Gbps", "x86_64"),
        ("m5.2xlarge", 8, 32.0, "Up to 10 Gbps", "x86_64"),
        ("m6i.large", 2, 8.0, "Up to 12.5 Gbps", "x86_64"),
        ("m6i.xlarge", 4, 16.0, "Up to 12.5 Gbps", "x86_64"),
        ("m6g.medium", 1, 4.0, "Up to 10 Gbps", "arm64"),
        ("m6g.large", 2, 8.0, "Up to 10 Gbps", "arm64"),
        ("m7i.large", 2, 8.0, "Up to 12.5 Gbps", "x86_64"),
        ("m7i-flex.large", 2, 8.0, "Up to 12.5 Gbps", "x86_64"),
        ("m7g.medium", 1, 4.0, "Up to 12.5 Gbps", "arm64"),
        ("m7g.large", 2, 8.0, "Up to 12.5 Gbps", "arm64"),
        ("r5.large", 2, 16.0, "Up to 10 Gbps", "x86_64"),
        ("r6i.large", 2, 16.0, "Up to 12.5 Gbps", "x86_64"),
        ("r7g.medium", 1, 8.0, "Up to 12.5 Gbps", "arm64"),
        ("g4dn.xlarge", 4, 16.0, "Up to 25 Gbps", "x86_64"),
        ("g5.xlarge", 4, 16.0, "Up to 10 Gbps", "x86_64"),
        ("p3.2xlarge", 8, 61.0, "Up to 10 Gbps", "x86_64"),
        ("i3.large", 2, 15.25, "Up to 10 Gbps", "x86_64"),
    ];
    raw.iter()
        .map(|(t, c, m, n, a)| InstanceTypeInfo {
            instance_type: (*t).to_string(),
            vcpu: *c,
            memory_gib: *m,
            network: (*n).to_string(),
            arch: (*a).to_string(),
        })
        .collect()
}
