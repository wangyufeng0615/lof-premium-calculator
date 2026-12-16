import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "lof-premium-calculator",
		compatibilityDate: "2026-08-04",
		entrypoint: "src/index.ts",
		previewUrls: false,
		observability: {
			enabled: true,
			headSamplingRate: 1,
			issues: {
				enabled: true,
			},
			logs: {
				enabled: true,
				invocationLogs: true,
			},
		},
		triggers: [
			triggers.scheduled({
				// 交易日北京时间 14:00–15:58（UTC 06:00–07:58）每 2 分钟一次，一天一轮，收盘前出结果
				schedule: "*/2 6-7 * * MON-FRI",
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			LOF_CACHE: bindings.kv({
				id: "5ad4794049a740a2ada3e22209295b26",
			}),
		},
	},
});
