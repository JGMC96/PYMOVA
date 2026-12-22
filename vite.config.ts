import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  server: {
    // Abierto a la red solo en el entorno de Lovable, que lo necesita para la vista previa.
    // En un ordenador, el servidor de desarrollo no se expone a la wifi (S13). Para probar
    // desde otro dispositivo de confianza: npm run dev -- --host
    host: process.env.LOVABLE_DEV_SERVER === "true" ? "::" : "localhost",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  plugins: [react(), mode === "development" && componentTagger()].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
}));
