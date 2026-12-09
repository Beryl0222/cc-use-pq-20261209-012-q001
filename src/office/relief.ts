import {check} from "../stream/table.js";
import {order} from "../stream/values.js";
import {type Intake} from "./intake.js";

/**
 * Review what a suspension left each affected ticket owed: the retained
 * interval, the current commitment and whether it can actually be used to board.
 */
export function reliefs(source:Intake,now:number){
  const rows=[];
  for(const ticket of source.desk.tickets.byId.values()){
    const relief=ticket.relief;
    if(!relief) continue;
    const candidate=ticket.itinerary.find(item=>item.provisional&&item.state==="reserved");
    const lapsed=relief.state==="provisional"&&
      ((relief.expires!==null&&now>=relief.expires)||(candidate!==undefined&&candidate.depart<now));
    const state=lapsed?"unresolved":relief.state;
    const boardable=state==="firm"||(state==="provisional"&&!lapsed);
    const onward=ticket.itinerary.filter(item=>item.state==="reserved"&&!item.provisional);
    rows.push({ticket:ticket.id,party:ticket.party,status:ticket.status,relief:state,
      boardable,expires:state==="provisional"?relief.expires:null,retained:relief.retained,reason:relief.reason,
      destination:ticket.destination,deadline:ticket.deadline,load:ticket.load,
      next:onward.length?{trip:onward[0].segment.trip,from:onward[0].from,to:onward[0].to,
        depart:onward[0].depart,arrive:onward[0].arrive}:null,
      proof:relief.proof});
  }
  return {at:now,rows:rows.sort((a,b)=>order(a.ticket,b.ticket)),fault:source.fault};
}

export function suspensions(source:Intake){
  check(!source.fault,"partial",0,"停开资料不完整，不能据以变更车票");
  return {closures:source.desk.tickets.closures.all()};
}
