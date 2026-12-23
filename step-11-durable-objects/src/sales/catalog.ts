import type { Client } from "pg";

// The customers and products an order form offers, for ONE company. Both lists
// are cut at MAX_OPTIONS so the tool result stays small (a form with thousands
// of options is the wrong screen: the model should narrow the choice first).
export const MAX_OPTIONS = 200;

export interface CustomerOption {
  customer_id: number;
  name: string;
  city: string;
}
export interface ProductOption {
  product_id: number;
  name: string;
  list_price: number;
}
export interface OrderFormOptions {
  customers: CustomerOption[];
  products: ProductOption[];
  truncated: boolean;
}

export async function orderFormOptions(client: Client, orgId: string): Promise<OrderFormOptions> {
  // One extra row tells us whether the list was cut.
  const customers = (
    await client.query<CustomerOption>("SELECT customer_id, name, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2", [orgId, MAX_OPTIONS + 1])
  ).rows;
  const products = (
    await client.query<ProductOption>("SELECT product_id, name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2", [orgId, MAX_OPTIONS + 1])
  ).rows;
  const truncated = customers.length > MAX_OPTIONS || products.length > MAX_OPTIONS;
  return { customers: customers.slice(0, MAX_OPTIONS), products: products.slice(0, MAX_OPTIONS), truncated };
}
