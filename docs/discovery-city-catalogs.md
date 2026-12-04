# 岗位发现城市目录维护

目录按平台独立保存在 `src/shared/discovery-cities/`，由 `src/shared/discovery-cities.ts` 注册，运行时不下载。各平台 JSON 记录官方来源与核验日期。

## 目录覆盖与架构

Main 的每个平台 adapter 仅加载自己的 JSON，使用 `discovery-city-catalog.ts` 的纯函数构建索引，经 `PlatformAdapter.cities` 提供查询。Main 的 Service、运行时及平台能力均通过 adapter 访问目录。全平台元数据注册表供 Renderer 选择城市与诊断使用。两端共享同一份 JSON 和索引算法，回归测试核对所有城市、别名及原生代码一致。

| 平台                   | 标识／目录文件   | 城市级选项 |
| ---------------------- | ---------------- | ---------: |
| BOSS 直聘              | `boss.json`      |        373 |
| 猎聘                   | `liepin.json`    |        373 |
| 智联招聘               | `zhilian.json`   |        373 |
| 前程无忧               | `wuyou.json`     |        385 |
| 国聘                   | `iguopin.json`   |        373 |
| 实习僧                 | `shixiseng.json` |        395 |
| 鱼泡直聘               | `yupao.json`     |        373 |
| 牛客                   | `nowcoder.json`  |        413 |
| 国家大学生就业服务平台 | `ncss.json`      |        388 |

九个平台的规范地区并集为 **450**，全部勾选时交集为 **365**。数量随目录内容变化，界面按所选平台实时计算交集。

## 数据来源与取值层级

- BOSS 读取 `zpData.cityList` 各省级分组的直接子项，保留 `firstChar` 和官方名称。城市级选项包括白杨市、东沙群岛。[官方城市接口](https://www.zhipin.com/wapi/zpCommon/data/city.json)
- 猎聘取 `part_1.list` 中父级属于 `province.list` 的 `ca=3` 城市，以及四个直辖市和港澳台，保留雄安新区、杨凌等官网选项。父级代码保留网站分组，港澳台为 `gangaotai`。目录接口的网页请求头包括 `X-Client-Type: web`、`X-Fscp-Version: 1.1`、`X-Fscp-Std-Info`（`client_id: 40108`）、`X-Fscp-Bi-Stat`（官网 location）和独立的 `X-Fscp-Trace-Id`。[官方地区接口](https://api-dok.liepin.com/api/com.liepin.bd.p.v4.get-all-dq?part=part_1%2Cpart_2%2Ccountry%2Cprovince&sc=0&from=component)
- 智联取省级分组下 `CITY` 和 `MUNICIPALITY`。热门分组中的直辖市按代码去重，港澳台分别保留省级归属，目录包含西咸新区、洋浦经济开发区等城市级选项。北屯市代码为 `932`，与台湾北屯区分别处理。[官方地区关系接口](https://fe-api.zhaopin.com/c/datanormalization/region-relation?maxLevel=3&canSelectCity=1&canSelectProvince=0&canSelectUnlimit=0&canSelectWholeCountry=0&canSelectForeignCountry=0)
- 前程无忧取字母分组（`type=0`）和港澳台（`type=3`），省级归属按官网代码所属省份核对。完整保留昆山、常熟、义乌、雄安新区等网站直接列出的城市级选项。[官方城市字典](https://js.51jobcdn.com/in/js/2023/dd/dd_city.json)
- 国聘保留城市级节点、直辖市和港澳台整地区选项。`code` 使用官网的点分层级字符串，`parentCode` 保存省级分组代码，例如北京 `000000.110000`、上海 `000000.310000`、三沙 `000000.460000.460300`。适配器按省级分组和原始控件名称选择城市，直辖市使用官网“全北京”等整体选项。[官方地区树](https://gp-api.iguopin.com/api/base/districts/v1/tree)
- 实习僧取“全国 → 区域 → 省级分组 → 城市”的直接城市选项。查询值、`code` 与 `platformName` 使用相同官方名称。新竹与新竹县、嘉义与嘉义县分别保留。[官方城市目录](https://www.shixiseng.com/proxy-prefix/new-intern-api-host/api/interns/v3.0/interns/cityall)
- 鱼泡取全国 34 个省级分组。北京、上海、天津、重庆及港澳台使用整体选项，其余取 `areaType=2` 的直接子项。原始 `id` 为 `code`，省级 `id` 为 `parentCode`，官方名称为 `platformName`，例如北京 `2`、上海 `25`。草湖市规范名为“草湖”，英文展示为 `Caohu`。[官方地区树](https://yupao-prod.yupaowang.com/lbs/v2/area/tree)
- 牛客与官网 CityFilter 一致，取 `allCities` 中“中国”的 `level2/level3` 直接选项。`code` 和 `platformName` 保留官网原名，提交表单 `jobCity` 使用该原名。台中县、台南县、高雄县与对应城市分别保留，南沙、南海及官网历史名称按原分组保存。[官方城市目录](https://api-cdn.nowcoder.com/nccommon/city/all)
- 国家大学生就业服务平台按官方地区目录和 Cascader 层级读取。普通省取城市级选项，直辖市、港澳台使用两位码，例如北京 `11`、上海 `31`，普通地级市使用四位码，例如广州 `4401`。省直辖、直管与兵团分组展开实际城市，保留六位码及中间 `parentCode`，例如济源 `419001`。官网第二级的农垦、森工管理局等选项保持原分组。[官方地区目录](https://job.ncss.cn/student/code?type=areacodejc)

各平台目录只收录其城市级筛选范围，普通区县、重复热门城市及海外分组按对应来源规则排除。不同平台的代码、分组和粒度独立保存，规范名称用于本地交集。

目录维护与岗位采集分别验证。实时采集统一执行平台官方会话检查，认证规则见 [岗位发现](job-discovery.md#账号与会话)。

## 更新规则

每个 JSON 独立包含 `verifiedAt`、`sources` 和 `cities`。城市保存规范 `name`、`province`、`initial`，以及本站 `code`、`platformName` 和需要时的 `parentCode`。所有代码均为字符串，保留前导零。

**交集只对 `name` 做字符串精确匹配**。省级归属用于目录核验及官网控件选择，同一地点的行政后缀及民族自治全称在源 JSON 中逐项规范。例如“北屯市”规范为“北屯”，“恩施州 / 恩施土家族苗族自治州”规范为“恩施”，“锡盟 / 锡林郭勒盟”规范为“锡林郭勒”。“广州”等地名本身的“州”，以及新竹县、嘉义县等用于区分不同地点的后缀均保留。运行时按目录中的名称计算交集，各平台独立保留其地区粒度。

`platformName` 保留官网控件的原始展示名，不参与交集。`aliases` 显式列出已有查询名称和官网别称，只用于历史查询及城市代码查找，不增加选择器选项，也不参与交集。不在运行时生成别名或猜测后缀。

更新时读取完整官方目录，核对新增、删除和代码变化，不从其他网站目录裁剪数据。统一源数据中的名称，确保每个平台规范名称和代码唯一。若出现不同地点同名，维护源数据时为它们设置一致且可区分的名称。特别检查直辖市、省直辖地区、自治州简称、港澳台和网站自有城市级选项。

执行城市目录、真实选择器、发现页面、Service/MCP 和来源适配器测试。使用单站特有城市和多站共同城市核验官方控件及实际提交代码。登录或验证阻塞必须记录，不能以“空结果”或目录存在替代采集成功。

## 城市名称国际化

城市展示名按语言维护在 `src/renderer/locales/zh-cn.ts` 和 `src/renderer/locales/en-us.ts` 的 `discoveryCities` 中，覆盖九个平台目录并集的 450 个地区。中文展示使用规范名称。`i18n.ts` 只负责初始化与语言注册，选择器通过 vue-i18n 读取英文文案以支持双语搜索。新增城市时同步补充两个语言文件的展示名，无需给各平台目录重复添加译名。英文同名项显式附加省份，例如苏州和宿州分别显示 `Suzhou (Jiangsu)`、`Suzhou (Anhui)`。

城市选择器和搜索历史标签随 `zh-CN` / `en-US` 切换。选择器在两种语言下都支持中文和英文搜索，忽略英文字母大小写、重音、空格和音节分隔符。切换语言只更新展示，保留已选值、平台集合和锁定状态。历史别名通过已有目录映射展示译名，未知历史城市保留原文。官网返回的岗位地点、公司名和 JD 不自动翻译。

交集、城市代码查找、搜索提交、MCP 能力列表及持久化查询继续使用规范中文名称和原有代码。英文标签不作为查询标识，也不参与交集。所有译名随应用发布，运行时不联网翻译。

普通地名采用拼音，常用译名及多音字逐项核对，最终文本保存在语言文件中。特殊地名参考官方英文用法。[国务院英文网站新疆地名](https://english.www.gov.cn/archive/whitepaper/202107/14/content_WS60ee599bc6d0df57f98dcd8c.html)、[国新办英文网站西藏地名](https://english.scio.gov.cn/2019-03/27/content_74618430_11.htm)

## 验证范围

目录回归核对每个平台的全部名称、别名、代码和两端索引一致性，以及规范名称并集的双语覆盖。选择器测试覆盖平台交集、双语搜索、语言切换和历史回填。真实网站验证另行核对官网城市控件与搜索请求中的代码，记录实际覆盖城市及登录、验证阻断。
