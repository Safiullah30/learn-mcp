import ordersTableHtml from "../dist/ui/orders-table.html?raw";
import salesChartHtml from "../dist/ui/sales-chart.html?raw";
import orderFormHtml from "../dist/ui/order-form.html?raw";

export const UI_RESOURCES = {
	ordersTable: {
		uri: "ui://stockroom/orders-table",
		name: "OrdersTable",
		title: "Orders Table",
		description: "Interactive orders table widget for the signed-in organization.",
		html: ordersTableHtml,
	},
	salesChart: {
		name: "SalesChart",
		uri: "ui://stockroom/sales-chart",
		title: "Sales Summary Chart",
		description: "Interactive sales summary chart widget for the signed-in organization.",
		html: salesChartHtml,
	},
	orderForm: {
		name: "OrderForm",
		uri: "ui://stockroom/order-form",
		title: "Order Entry Form",
		description: "Interactive order-entry form widget that calls create_order via the host.",
		html: orderFormHtml,
	},
} as const;
