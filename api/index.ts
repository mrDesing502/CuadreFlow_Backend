// Función de Vercel: `vercel.json` le reenvía todas las rutas y Express ve la URL original.
import { createVercelHandler } from '../src/vercel.js';

export default createVercelHandler();
