import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { ConflictAlertDialog } from "@/components/ConflictAlertDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { lazy, Suspense } from "react";
import { Loader2 } from "lucide-react";
import { AppLayout } from "./components/AppLayout";
import { RequireAuth } from "./components/RequireAuth";
import { RequireAdmin } from "./components/RequireAdmin";
import { AuthProvider, useAuth } from "./contexts/AuthContext";
import { JobsProvider } from "./contexts/JobsContext";
import { ShareLocationProvider } from "./contexts/ShareLocationContext";
import LoginPage from "./pages/LoginPage";

// Heavy routes (maps, drag-drop, calendars, charts) are split to keep the
// initial mobile bundle small.
const AdminDashboard = lazy(() => import("./pages/AdminDashboard"));
const JobCategoryPage = lazy(() => import("./pages/JobCategoryPage"));
const TechnicianPage = lazy(() => import("./pages/TechnicianPage"));
const ServiceCyclePage = lazy(() => import("./pages/ServiceCyclePage"));
const CustomerConfirmation = lazy(() => import("./pages/CustomerConfirmation"));
const CustomersPage = lazy(() => import("./pages/CustomersPage"));
const UsersPage = lazy(() => import("./pages/UsersPage"));
const NotFound = lazy(() => import("./pages/NotFound"));
const DailyRoutePage = lazy(() => import("./pages/DailyRoutePage"));
const WorkSchedulePage = lazy(() => import("./pages/WorkSchedulePage"));

const queryClient = new QueryClient();

const RouteFallback = () => (
  <div className="flex items-center justify-center py-20" dir="rtl">
    <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
  </div>
);

// Technicians have no dashboard — "/" is just the door to their daily route.
// Kept outside the lazy boundary so employees never fetch the admin board chunk.
// No loading guard needed: RequireAuth already waits for the profile (and therefore
// the role) to resolve before rendering any of this.
const HomeRoute = () => {
  const { isAdmin } = useAuth();
  return isAdmin ? <AdminDashboard /> : <Navigate to="/daily-route" replace />;
};

const App = () => ( 
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <ConflictAlertDialog />
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            {/* Public routes (no auth, no app shell) */}
            <Route path="/login" element={<LoginPage />} />
            <Route path="/confirm" element={<Suspense fallback={<RouteFallback />}><CustomerConfirmation /></Suspense>} />

            {/* Authenticated app */}
            <Route
              path="*"
              element={
                <RequireAuth>
                  <JobsProvider>
                    {/* Above the router on purpose: location sharing must survive the technician
                        navigating between /daily-route and /technician. */}
                    <ShareLocationProvider>
                    <AppLayout>
                      <Suspense fallback={<RouteFallback />}>
                      <Routes>
                        <Route path="/" element={<HomeRoute />} />
                        <Route path="/daily-route" element={<DailyRoutePage />} />
                        <Route path="/malfunctions" element={<RequireAdmin><JobCategoryPage category="malfunctions" /></RequireAdmin>} />
                        <Route path="/installations" element={<RequireAdmin><JobCategoryPage category="installations" /></RequireAdmin>} />
                        <Route path="/service" element={<RequireAdmin><ServiceCyclePage /></RequireAdmin>} />
                        <Route path="/work-schedule" element={<RequireAdmin><WorkSchedulePage /></RequireAdmin>} />
                        <Route path="/technician" element={<TechnicianPage />} />
                        <Route path="/customers" element={<RequireAdmin><CustomersPage /></RequireAdmin>} />
                        <Route path="/users" element={<RequireAdmin><UsersPage /></RequireAdmin>} />
                        <Route path="*" element={<NotFound />} />
                      </Routes>
                      </Suspense>
                    </AppLayout>
                    </ShareLocationProvider>
                  </JobsProvider>
                </RequireAuth>
              }
            />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
