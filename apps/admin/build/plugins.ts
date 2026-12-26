import vue from "@vitejs/plugin-vue";
import vueJsx from "@vitejs/plugin-vue-jsx";
import tailwindcss from "@tailwindcss/vite";
import Icons from "unplugin-icons/vite";
import svgLoader from "vite-svg-loader";
import viteCompressionPlugin from "vite-plugin-compression";

export function getPluginsList(
  viteCdn: string,
  compression: string
): Array<any> {
  const plugins: Array<any> = [
    vue(),
    vueJsx(),
    tailwindcss(),
    svgLoader(),
    Icons({
      autoInstall: false,
      compiler: "vue3"
    })
  ];

  // gzip 压缩
  if (compression === "gzip") {
    plugins.push(
      viteCompressionPlugin({
        ext: ".gz",
        algorithm: "gzip",
        threshold: 10240
      })
    );
  }

  if (compression === "brotli") {
    plugins.push(
      viteCompressionPlugin({
        ext: ".br",
        algorithm: "brotliCompress",
        threshold: 10240
      })
    );
  }

  return plugins;
}
