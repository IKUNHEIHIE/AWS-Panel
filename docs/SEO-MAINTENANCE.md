# AWS-Panel 公共介绍页维护

站点仅包含已公开的项目介绍，不是真实管理面板，也不加载凭据。

1. GitHub 仓库 Settings → Pages → Build and deployment → Deploy from a branch，选择 main 和 /docs，再保存。
2. GitHub Pages 发布成功后确认 https://ikunheihie.github.io/AWS-Panel/ 与 https://ikunheihie.github.io/AWS-Panel/en/ 能访问，且 https://ikunheihie.github.io/AWS-Panel/sitemap.xml 返回 XML。
3. 仓库 About 建议描述：Open-source, self-hosted AWS management panel for EC2, Lightsail, CloudFront, VPC and Cost Explorer | 开源 AWS 云资源管理面板。Website 填 https://ikunheihie.github.io/AWS-Panel/。
4. 可在 Google Search Console 添加 URL-prefix 属性 https://ikunheihie.github.io/AWS-Panel/，按页面提供的方式验证所有权（例如保存 Google 提供的实际验证 HTML 到 docs/，不要自行编造 token），验证后提交 sitemap.xml，按需对中文及英文主页申请编入索引。在 Bing Webmaster Tools 可按官方流程验证并提交同一站点地图。百度资源平台若接受该站点及验证方式，完成验证后使用其链接提交功能。
5. 保持介绍页与已验证功能一致。现有仓库未提供实际应用截图，首页以明确标注的功能示意替代。将来可补充在隔离演示实例中捕获、无真实账户数据的截图，添加说明和替代文字。

不改生产应用入口，不直接提交管理面板登录页。提交站点地图不能保证收录或排名。
