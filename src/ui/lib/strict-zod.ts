import { z } from "zod";

// The server does not allow pages to make code from text, which zod would try.
// It decides that when a type is made, so this comes before every type.
z.config({ jitless: true });
