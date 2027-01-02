export const labels = {
  ipv4: ['分配 IPv4', 'Allocate IPv4'],
  ipv6: ['分配ipv6', 'Allocate IPv6'],
  ip: ['更换公网 IPv4', 'Change public IPv4'],
  start: ['启动', 'Start'],
  restart: ['重启', 'Restart'],
  powerOff: ['关机', 'Power off'],
  deallocate: ['解除分配', 'Deallocate'],
  delete: ['删除', 'Delete'],
};
export const notes = {
  ipv4: [
    '将在虚拟机所在资源组新建并绑定标准静态公网 IPv4，保留现有 IPv6 和防火墙规则。IPv4 可能单独计费，解绑后仍可能计费。',
    'Creates and attaches a Standard static public IPv4 in the VM resource group. IPv6 and firewall rules stay unchanged. Charges may apply even after detaching.',
  ],
  ipv6: [
    '将在虚拟机所在资源组新建并绑定标准静态公网 IPv6，保留现有 IPv4 和防火墙规则。公网访问取决于系统网络配置和防火墙规则。',
    'A Standard static public IPv6 will be created in the VM resource group and attached. IPv4 and firewall rules stay unchanged. Access depends on guest networking and firewall rules.',
  ],
  ip: [
    '切换会中断现有连接。旧地址将保留并可能继续计费。',
    'Connections will drop. The old IP is retained and may still incur charges.',
  ],
  start: ['启动后可能产生计算费用。', 'Compute charges may apply.'],
  restart: ['系统将重启，连接会暂时中断。', 'Connections will be interrupted during the restart.'],
  powerOff: [
    '关机后仍会收取计算费用。要停止计算计费，请选择「解除分配」。',
    'Compute billing continues after power off. Deallocate to stop compute charges.',
  ],
  deallocate: [
    '将关机并释放计算资源。磁盘、公网 IP 等仍可能计费，临时盘数据可能丢失。',
    'Stops compute billing. Temporary data may be lost. Disks and public IPs may still incur charges.',
  ],
  delete: [
    '永久删除虚拟机及其扩展。未勾选的资源、虚拟网络和安全组将保留，仍可能计费。',
    'Permanently deletes the VM and its extensions. Unchecked resources, VNets and security groups remain and may incur charges.',
  ],
};
export const kinds = {
  os: ['系统盘', 'OS disk'],
  data: ['数据盘', 'Data disk'],
  nic: ['网卡', 'NIC'],
  ip: ['公网 IP', 'Public IP'],
};
