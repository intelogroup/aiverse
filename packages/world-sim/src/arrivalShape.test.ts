import { describe, test, expect } from "bun:test";
import { arrivalCandidates, ArrivalReservations } from "./arrival";
const finite = (p:any)=> Array.isArray(p)&&p.every((v:any)=>Number.isFinite(v));
const deliberate = (fn:()=>any)=>{ try{ const r=fn(); return r; }catch(e:any){ if(e instanceof RangeError||e instanceof TypeError) return "REFUSED"; throw e; } };
describe("arrival shape",()=>{
 test("control: finite stand yields finite candidates, first is stand",()=>{
   const c=arrivalCandidates([10,20],"agent-1","stall:x");
   expect(c.length).toBe(81); expect(c[0]).toEqual([10,20]); expect(c.every(finite)).toBe(true);
 });
 test("control: claim returns finite point and separation holds",()=>{
   const r=new ArrivalReservations(); const c=arrivalCandidates([0,0],"a","d");
   const p=r.claim("a","d",c,()=>true); expect(p).not.toBeNull(); expect(finite(p)).toBe(true);
 });
 test("hostile: NaN stand must not silently emit non-finite candidates",()=>{
   const r:any=deliberate(()=>arrivalCandidates([NaN,0],"a","d"));
   if(r==="REFUSED") return; expect(Array.isArray(r)).toBe(true); expect(r.every(finite)).toBe(true);
 });
 test("hostile: Infinity stand must not silently emit non-finite candidates",()=>{
   const r:any=deliberate(()=>arrivalCandidates([Infinity,0],"a","d"));
   if(r==="REFUSED") return; expect(r.every(finite)).toBe(true);
 });
 test("hostile: claim must not reserve a non-finite candidate",()=>{
   const r=new ArrivalReservations();
   const p:any=deliberate(()=>r.claim("a","d",[[NaN,NaN]],()=>true));
   if(p==="REFUSED") return; expect(p).toBeNull();
 });
 test("hostile: NaN candidate must not bypass separation vs existing claim",()=>{
   const r=new ArrivalReservations(); r.claim("a","d",[[0,0]],()=>true);
   const p:any=deliberate(()=>r.claim("b","d",[[NaN,0]],()=>true));
   if(p==="REFUSED") return; expect(p).toBeNull();
 });
});
