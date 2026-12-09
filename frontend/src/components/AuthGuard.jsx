import { Navigate, useLocation } from "react-router-dom";
import { isAuthenticated } from "../lib/auth";
import { withNext, currentPathForNext } from "../lib/returnTo";

// Pages behind sign-in. A signed-out visitor goes to the public landing page
// (2026-05-24), which has the Sign in buttons.
// Regression 12/08/2026 #99: the address they asked for travels along as
// ?next=... so that after signing in they land on it (for example the weekly
// digest's /schedule-review link), not on the home page.
export default function AuthGuard({ children }) {
  const location = useLocation();
  if (!isAuthenticated()) {
    return <Navigate to={withNext("/landing", currentPathForNext(location))} replace />;
  }
  return children;
}
