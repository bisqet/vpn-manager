import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ReactDOM from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "./styles/responsive.css";
import App from "./App";
import { getRouterBasename } from "./basePath";

const queryClient = new QueryClient();
const router = createBrowserRouter([{ path: "*", element: <App /> }], {
  basename: getRouterBasename(),
});

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Root element not found");
}

ReactDOM.createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
