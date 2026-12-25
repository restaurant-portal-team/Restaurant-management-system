/**
 * F21 (decision D2): clearly identifiable demo data for local development and demonstrations.
 * Every name starts with "Demo" and every table carries the label "Demo"; no credential, token or password
 * appears here. Staff accounts are created PENDING and are activated only through the normal owner
 * setup-link workflow.
 */
import type { IngredientUnit } from '../ingredients/quantity.js';
import type { ManagedRole } from '../staff/staff.types.js';

export interface DemoIngredient {
  name: string;
  unit: IngredientUnit;
  initialStock: string;
  minimumStock: string;
}

export interface DemoDish {
  name: string;
  category: string;
  price: string;
  description: string;
  /** Ingredient name -> quantity per dish (in the ingredient's unit). */
  recipe: Readonly<Record<string, string>>;
}

export interface DemoTable {
  number: number;
  label: string;
}

export interface DemoStaff {
  fullName: string;
  email: string;
  role: ManagedRole;
}

export const DEMO_INGREDIENTS: readonly DemoIngredient[] = [
  {
    name: 'Demo Chicken',
    unit: 'G',
    initialStock: '20000',
    minimumStock: '3000',
  },
  {
    name: 'Demo Basmati Rice',
    unit: 'G',
    initialStock: '25000',
    minimumStock: '5000',
  },
  {
    name: 'Demo Wheat Flour',
    unit: 'G',
    initialStock: '20000',
    minimumStock: '4000',
  },
  {
    name: 'Demo Yogurt',
    unit: 'G',
    initialStock: '10000',
    minimumStock: '2000',
  },
  {
    name: 'Demo Tomato',
    unit: 'G',
    initialStock: '10000',
    minimumStock: '2000',
  },
  {
    name: 'Demo Cooking Oil',
    unit: 'ML',
    initialStock: '15000',
    minimumStock: '3000',
  },
  {
    name: 'Demo Mint Leaves',
    unit: 'G',
    initialStock: '2000',
    minimumStock: '300',
  },
  {
    name: 'Demo Milk',
    unit: 'ML',
    initialStock: '10000',
    minimumStock: '2000',
  },
];

export const DEMO_CATEGORIES: readonly { name: string; sortOrder: number }[] = [
  { name: 'Demo Mains', sortOrder: 900 },
  { name: 'Demo Breads and Sides', sortOrder: 901 },
  { name: 'Demo Drinks', sortOrder: 902 },
];

export const DEMO_DISHES: readonly DemoDish[] = [
  {
    name: 'Demo Chicken Karahi',
    category: 'Demo Mains',
    price: '1450',
    description: 'Demo dish: chicken cooked with tomato in a karahi.',
    recipe: {
      'Demo Chicken': '250',
      'Demo Tomato': '120',
      'Demo Cooking Oil': '40',
      'Demo Yogurt': '30',
    },
  },
  {
    name: 'Demo Chicken Biryani',
    category: 'Demo Mains',
    price: '950',
    description: 'Demo dish: layered basmati rice and chicken.',
    recipe: {
      'Demo Basmati Rice': '200',
      'Demo Chicken': '180',
      'Demo Yogurt': '40',
      'Demo Cooking Oil': '25',
    },
  },
  {
    name: 'Demo Plain Naan',
    category: 'Demo Breads and Sides',
    price: '60',
    description: 'Demo dish: tandoor bread.',
    recipe: { 'Demo Wheat Flour': '120', 'Demo Cooking Oil': '5' },
  },
  {
    name: 'Demo Mint Raita',
    category: 'Demo Breads and Sides',
    price: '150',
    description: 'Demo dish: yogurt with mint.',
    recipe: { 'Demo Yogurt': '120', 'Demo Mint Leaves': '5' },
  },
  {
    name: 'Demo Mint Lassi',
    category: 'Demo Drinks',
    price: '250',
    description: 'Demo drink: yogurt, milk and mint.',
    recipe: {
      'Demo Yogurt': '150',
      'Demo Milk': '100',
      'Demo Mint Leaves': '3',
    },
  },
];

/**
 * High table numbers so demo tables never collide with a restaurant's real numbering, and outside the ranges the
 * isolated live suites reserve for their own fixtures (9000-9999 and 8999; F20 used 8920).
 */
export const DEMO_TABLES: readonly DemoTable[] = [
  { number: 8101, label: 'Demo' },
  { number: 8102, label: 'Demo' },
  { number: 8103, label: 'Demo' },
  { number: 8104, label: 'Demo' },
];

/** example.test is a reserved domain (RFC 6761): these addresses can never reach a real mailbox. */
export const DEMO_STAFF: readonly DemoStaff[] = [
  {
    fullName: 'Demo Kitchen',
    email: 'demo.kitchen@example.test',
    role: 'KITCHEN_STAFF',
  },
  {
    fullName: 'Demo Waiter',
    email: 'demo.waiter@example.test',
    role: 'WAITER',
  },
];
