import {check} from "../stream/table.js";
import {order} from "../stream/values.js";
import {type Intake} from "./intake.js";

export function accessible(source:Intake,stop?:string){
  const schedule=source.desk.schedule;
  if(stop) schedule.stop(stop);
  const vehicles=schedule.catalogue().trips.filter(trip=>!stop||trip.calls.some(c=>c.stop===stop));
  const rows=vehicles.map(trip=>{
    const loads=source.desk.tickets.loads.report(trip);
    const booked=loads.reduce((total,use)=>Math.max(total,use.reserved.chairs),0);
    const used=loads.reduce((total,use)=>Math.max(total,use.used.chairs),0);
    const noRoom=loads.filter(row=>!row.room.chairs).map(row=>[row.from,row.to]);
    return {trip:trip.id,places:trip.chairs,booked,used,noRoom};
  }).sort((a,b)=>order(a.trip,b.trip));
  const connections=schedule.catalogue().walks.filter(w=>!stop||w.from===stop).map(w=>({...w,
    usable:w.stepFree&&schedule.stop(w.from).stepFree&&schedule.stop(w.to).stepFree}));
  return {stop:stop??null,rows,connections,fault:source.fault};
}

export function rights(source:Intake,ticket:string,now?:number){
  const existing=source.desk.tickets.get(ticket);
  const allowed=source.desk.schedule.catalogue().sources;
  const clock=now??source.desk.tickets.clock;
  const relief=existing.relief;
  const provisional=relief?.state==="provisional"&&(relief.expires===null||clock<relief.expires);
  const lapsed=relief?.state==="provisional"&&!provisional;
  const boardable=relief===null||relief.state==="firm"||provisional;
  const legs=existing.itinerary.map(row=>{
    const groups=allowed.filter(s=>s.boarding.includes(row.segment.trip)).map(s=>s.id).sort(order);
    const state=lapsed&&row.provisional&&row.state==="reserved"?"expired":row.state;
    return {trip:row.segment.trip,stop:row.from,next:row.to,chairReadyRequired:existing.load.chairs>0,
      acceptedSources:groups,used:row.evidence,state,provisional:row.provisional,
      boardable:state==="reserved"&&(!row.provisional||provisional)};
  });
  return {ticket,expiresAt:existing.deadline,boardable,legs,relief:relief&&{
    state:lapsed?"unresolved":relief.state,retained:relief.retained,reason:relief.reason,
    expires:provisional?relief.expires:null,candidateValid:provisional,
    originalDeadline:existing.deadline}};
}

export function stranded(source:Intake,now:number){
  const open=source.desk.tickets.inspect(now);
  const result=[];
  for(const status of open){
    if(!status.noShow&&status.status!=="missed") continue;
    const ticket=source.desk.tickets.get(status.id);
    const failed=ticket.itinerary.find(row=>row.state==="missed"||row.state==="reserved");
    check(failed,"stranded_state",0,"无法识别缺失的车段");
    const prior=ticket.itinerary.filter(row=>row.state==="boarded").at(-1);
    result.push({ticket:status.id,party:status.party,places:ticket.load.places,chairs:ticket.load.chairs,
      lastKnown:prior?.to??ticket.origin,expectedTrip:failed.segment.trip,destination:ticket.destination,
      departure:failed.depart,proof:failed.evidence,recorded:status.status==="missed"});
  }
  return result.sort((a,b)=>a.departure-b.departure||order(a.ticket,b.ticket));
}
