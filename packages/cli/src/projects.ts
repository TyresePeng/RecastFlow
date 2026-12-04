/**
 * @file 多项目扫描 re-export：canonical 实现移至 @tyrese_guo_peng/recastflow-adapters
 * （src/projects.ts）——server 的 GET /api/projects 免重启重扫要消费同一份
 * 注册语义，而 server 不能反向依赖 cli（依赖方向 cli→server），故移入共享
 * adapters 层。本文件保留同位 re-export：index.ts 与本包测试的导入面不变。
 */
export { scanProjectRoots } from '@tyrese_guo_peng/recastflow-adapters'
